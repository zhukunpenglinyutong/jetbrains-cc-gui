package com.github.claudecodegui.ui;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.model.NodeDetectionResult;
import com.github.claudecodegui.provider.claude.ClaudeSDKBridge;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.provider.common.MarkerCliBridge;
import java.util.Map;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.startup.BridgePreloader;
import com.github.claudecodegui.util.FontConfigService;
import com.github.claudecodegui.util.HtmlLoader;
import com.github.claudecodegui.util.JBCefBrowserFactory;
import com.github.claudecodegui.util.JcefStartupDiagnostics;
import com.github.claudecodegui.util.LanguageConfigService;
import com.github.claudecodegui.util.PlatformUtils;
import com.github.claudecodegui.util.ThemeConfigService;
import com.google.gson.JsonArray;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.Messages;
import com.intellij.openapi.util.SystemInfo;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.openapi.wm.ToolWindowManager;
import com.intellij.ui.jcef.JBCefBrowser;
import com.intellij.ui.jcef.JBCefOSRHandlerFactory;
import com.intellij.ui.jcef.JBCefBrowserBase;
import com.intellij.ui.jcef.JBCefJSQuery;
import org.cef.browser.CefBrowser;
import org.cef.browser.CefFrame;
import org.cef.handler.CefLifeSpanHandlerAdapter;
import org.cef.handler.CefLoadHandlerAdapter;
import org.cef.handler.CefRequestHandler.TerminationStatus;
import org.cef.network.CefRequest;
import org.jetbrains.annotations.NotNull;

import javax.swing.*;
import java.awt.*;
import java.awt.datatransfer.Clipboard;
import java.awt.datatransfer.DataFlavor;
import java.awt.datatransfer.Transferable;
import java.awt.dnd.DnDConstants;
import java.awt.dnd.DropTarget;
import java.awt.dnd.DropTargetAdapter;
import java.awt.dnd.DropTargetDropEvent;
import java.io.File;
import java.util.List;
import java.util.Objects;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.IntPredicate;
import java.util.function.Supplier;

/**
 * Handles webview (JCEF browser) creation, configuration, error panels,
 * and webview lifecycle (reload, recreate, recovery).
 */
public class WebviewInitializer {

    private static final Logger LOG = Logger.getInstance(WebviewInitializer.class);
    private static final String NODE_PATH_PROPERTY_KEY = "claude.code.node.path";
    private static final int BRIDGE_INJECTION_FAST_RETRY_INTERVAL_MS = 100;
    private static final int BRIDGE_INJECTION_SLOW_RETRY_INTERVAL_MS = 1000;
    private static final int BRIDGE_INJECTION_FAST_RETRY_ATTEMPTS = 50;

    /** Identifies which side owns provider/model boot synchronization for a page load. */
    enum PageLoadKind {
        INITIAL_LOAD("initial_load", false),
        STARTUP_RETRY("startup_retry", false),
        RUNTIME_RECOVERY("runtime_recovery", true);

        private final String wireName;
        private final boolean authoritativeRecovery;

        PageLoadKind(String wireName, boolean authoritativeRecovery) {
            this.wireName = wireName;
            this.authoritativeRecovery = authoritativeRecovery;
        }
    }

    /**
     * Host interface providing access to window-level dependencies.
     */
    public interface WebviewHost {
        Project getProject();
        ClaudeSDKBridge getClaudeSDKBridge();
        CodexSDKBridge getCodexSDKBridge();
        Map<String, MarkerCliBridge> getCliBridges();
        JPanel getMainPanel();
        HtmlLoader getHtmlLoader();
        default String getDraftCacheKey() { return null; }
        HandlerContext getHandlerContext();
        JBCefBrowser getBrowser();
        JBCefOSRHandlerFactory getOsrHandlerFactory();
        void setBrowser(JBCefBrowser browser);
        boolean isDisposed();
        void activatePageGeneration(int pageGeneration);
        void handleJavaScriptMessage(int pageGeneration, String message);
        WebviewWatchdog getWebviewWatchdog();
        boolean isFrontendReady();
        boolean hasEverBeenFrontendReady();
        boolean isWebviewActive();
        void setFrontendReady(boolean ready);
    }

    private final WebviewHost host;

    private final Object bridgeLock = new Object();
    private final InitializationState initialization = new InitializationState();

    private static void applyNodePathToCliBridges(Map<String, MarkerCliBridge> cliBridges, String path) {
        if (cliBridges == null) {
            return;
        }
        for (MarkerCliBridge bridge : cliBridges.values()) {
            if (bridge != null) {
                bridge.setNodeExecutable(path);
            }
        }
    }

    /**
     * JCEF JS bridges for the current browser. Keeping each browser's queries
     * together prevents a stale load callback from using a replacement browser's
     * native callback handles during a watchdog recreation.
     */
    private volatile BrowserBridges bridges;
    private final BrowserCleanup<JBCefBrowser> browserCleanup = new BrowserCleanup<>(JBCefBrowser::dispose);
    private int pageGeneration;
    private PageLoadKind nextBrowserPageLoadKind = PageLoadKind.INITIAL_LOAD;
    // Scoped to this chat tab, including later browser replacements. Never change the IDE registry.
    private boolean windowsOsr;
    private volatile UUID recoveryDraftToken;
    private final AtomicReference<RecoveryDraftHandoff> pendingHandoff = new AtomicReference<>();

    public WebviewInitializer(WebviewHost host) {
        this.host = host;
    }

    /**
     * Create and configure UI components (browser, JS bridge, drag-and-drop).
     */
    public void createUIComponents() {
        if (!SwingUtilities.isEventDispatchThread()) {
            invokeLaterForToolWindow(this::createUIComponents);
            return;
        }
        if (isOwnerDisposed()) {
            return;
        }
        JBCefBrowser existingBrowser = this.host.getBrowser();
        if (browserCleanup.hasPendingCleanup()) {
            showWebviewRecoveryFailedPanel();
            return;
        }
        if (existingBrowser != null) {
            // Browser lifecycle is owned by this initializer. Remote JCEF can
            // report isClosed() for an active proxy, so a non-null host browser
            // is the authoritative signal that initialization already ran.
            LOG.debug("Skip duplicate webview initialization: browser is already active");
            return;
        }
        int initializationId = this.initialization.begin();
        if (initializationId == 0) {
            LOG.debug("Skip duplicate webview initialization: preparation is already running");
            return;
        }

        try {
            schedulePreparation(initializationId);
        } catch (RuntimeException | LinkageError error) {
            releaseInitialization(initializationId);
            if (!isOwnerDisposed()) {
                LOG.warn("Unable to schedule webview preparation", error);
                showErrorPanel();
            }
        }
    }

    private void schedulePreparation(int initializationId) {
        // Use the shared resolver from BridgePreloader for consistent state.
        com.github.claudecodegui.bridge.BridgeDirectoryResolver sharedResolver =
                BridgePreloader.getSharedResolver();

        // Check extraction state without blocking the EDT. The future continuation releases
        // this initialization only after it schedules a fresh attempt.
        if (sharedResolver.isExtractionInProgress()) {
            LOG.info("[ClaudeSDKToolWindow] Bridge extraction in progress, showing loading panel...");
            showLoadingPanel();
            waitForBridgeExtraction(initializationId, sharedResolver);
            return;
        }

        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        CodexSDKBridge codexSDKBridge = host.getCodexSDKBridge();
        Map<String, MarkerCliBridge> cliBridges = host.getCliBridges();
        PropertiesComponent props = PropertiesComponent.getInstance();
        String savedNodePath = props.getValue(NODE_PATH_PROPERTY_KEY);

        // Setting an already-known path is cheap; verification is deliberately deferred to
        // the preparation worker because it starts a subprocess and may wait several seconds.
        if (savedNodePath != null && !savedNodePath.trim().isEmpty()) {
            String trimmed = savedNodePath.trim();
            claudeSDKBridge.setNodeExecutable(trimmed);
            codexSDKBridge.setNodeExecutable(trimmed);
            applyNodePathToCliBridges(cliBridges, trimmed);
        }

        showLoadingPanel();
        LOG.info("Preparing webview environment and HTML on a background thread...");
        ApplicationManager.getApplication().executeOnPooledThread(() -> prepareUIComponents(
                initializationId,
                savedNodePath,
                props,
                claudeSDKBridge,
                codexSDKBridge,
                cliBridges,
                sharedResolver));
    }

    private void waitForBridgeExtraction(
            int initializationId,
            com.github.claudecodegui.bridge.BridgeDirectoryResolver sharedResolver
    ) {
        sharedResolver.getExtractionFuture()
                .thenAcceptAsync(ready -> {
                    if (ready) {
                        reinitializeAfterExtraction(initializationId);
                    } else {
                        completePreparedInitialization(
                                initializationId, InitializationResult.environmentUnavailable());
                    }
                })
                .exceptionally(error -> {
                    LOG.warn("Bridge extraction future failed: " + error.getMessage(), error);
                    completePreparedInitialization(
                            initializationId, InitializationResult.environmentUnavailable());
                    return null;
                });
    }

    /** Resolves blocking startup inputs before the EDT creates the native browser. */
    private void prepareUIComponents(
            int initializationId,
            String savedNodePath,
            PropertiesComponent props,
            ClaudeSDKBridge claudeSDKBridge,
            CodexSDKBridge codexSDKBridge,
            Map<String, MarkerCliBridge> cliBridges,
            com.github.claudecodegui.bridge.BridgeDirectoryResolver sharedResolver
    ) {
        try {
            if (!isCurrentInitialization(initializationId)) {
                return;
            }
            NodeDetectionResult nodeResult;
            if (savedNodePath != null && !savedNodePath.trim().isEmpty()) {
                String trimmed = savedNodePath.trim();
                nodeResult = claudeSDKBridge.verifyAndCacheNodePath(trimmed);
                if (nodeResult == null || !nodeResult.isFound()) {
                    completePreparedInitialization(
                            initializationId,
                            InitializationResult.invalidNodePath(
                                    trimmed,
                                    nodeResult != null ? nodeResult.getErrorMessage() : null));
                    return;
                }
            } else {
                // Auto-detection spawns shell probes and can hang in VM/container environments.
                NodeDetectionResult detected;
                try {
                    detected = claudeSDKBridge.detectNodeWithDetails();
                } catch (Exception e) {
                    LOG.error("Failed to auto-detect Node.js path: " + e.getMessage(), e);
                    detected = null;
                }

                if (detected != null && detected.isFound() && detected.getNodePath() != null) {
                    if (!isCurrentInitialization(initializationId)) {
                        return;
                    }
                    String detectedPath = detected.getNodePath();
                    props.setValue(NODE_PATH_PROPERTY_KEY, detectedPath);
                    claudeSDKBridge.setNodeExecutable(detectedPath);
                    codexSDKBridge.setNodeExecutable(detectedPath);
                    applyNodePathToCliBridges(cliBridges, detectedPath);
                    // Cache the verified version for dependency and session handlers. This extra
                    // probe remains off the EDT and preserves the previous cache contract.
                    claudeSDKBridge.verifyAndCacheNodePath(detectedPath);
                    nodeResult = detected;
                    LOG.info("Auto-detected Node.js: " + detectedPath
                            + " (" + detected.getNodeVersion() + ")");
                } else {
                    // Fall back to invoking "node" by name so checkEnvironment can still pass
                    // when the executable is reachable on PATH but discovery probes failed.
                    LOG.warn("Failed to auto-detect Node.js path. Error: "
                            + (detected != null ? detected.getErrorMessage() : "Unknown error"));
                    claudeSDKBridge.setNodeExecutable("node");
                    codexSDKBridge.setNodeExecutable("node");
                    applyNodePathToCliBridges(cliBridges, "node");
                    nodeResult = detected;
                }
            }

            if (!isCurrentInitialization(initializationId)) {
                return;
            }
            if (!claudeSDKBridge.checkEnvironment()) {
                if (sharedResolver.isExtractionInProgress()) {
                    LOG.info("Environment check is waiting for bridge extraction");
                    completePreparedInitialization(
                            initializationId, InitializationResult.waitForExtraction());
                    return;
                }
                if (sharedResolver.isExtractionComplete()) {
                    LOG.info("Environment check observed a just-completed extraction; retrying...");
                    completePreparedInitialization(
                            initializationId, InitializationResult.retryEnvironment());
                    return;
                }
                completePreparedInitialization(
                        initializationId, InitializationResult.environmentUnavailable());
                return;
            }

            // This reads and transforms the approximately 10 MB bundled page. Keep it off the
            // EDT even when the Node.js path was already cached.
            if (!isCurrentInitialization(initializationId)) {
                return;
            }
            String htmlContent = loadChatHtmlWithInitialTabState();
            completePreparedInitialization(
                    initializationId, InitializationResult.ready(nodeResult, htmlContent));
        } catch (Exception e) {
            LOG.error("Failed to prepare webview initialization: " + e.getMessage(), e);
            completePreparedInitialization(
                    initializationId, InitializationResult.failure(e.getMessage()));
        }
    }

    private void completePreparedInitialization(
            int initializationId,
            InitializationResult result
    ) {
        if (isOwnerDisposed()) {
            releaseInitialization(initializationId);
            return;
        }
        invokeLaterForToolWindow(() -> {
            if (!isCurrentInitialization(initializationId) || isOwnerDisposed()) {
                releaseInitialization(initializationId);
                return;
            }

            switch (result.status) {
                case WAIT_FOR_EXTRACTION:
                    waitForBridgeExtraction(initializationId, BridgePreloader.getSharedResolver());
                    return;
                case RETRY_ENVIRONMENT:
                    retryCheckEnvironmentWithBackoff(0, initializationId);
                    return;
                case INVALID_NODE_PATH:
                    releaseInitialization(initializationId);
                    showInvalidNodePathPanel(result.nodePath, result.errorMessage);
                    return;
                case READY:
                    try {
                        continueCreateUIComponentsAfterNodeSetup(initializationId, result.nodeResult, result.htmlContent);
                    } finally {
                        releaseInitialization(initializationId);
                    }
                    return;
                case ENVIRONMENT_UNAVAILABLE:
                case FAILURE:
                default:
                    // Release terminal results so a later explicit retry can start fresh.
                    releaseInitialization(initializationId);
                    if (result.errorMessage != null) {
                        LOG.warn("Webview preparation failed: " + result.errorMessage);
                    }
                    showErrorPanel();
                    return;
            }
        });
    }

    private boolean isCurrentInitialization(int initializationId) {
        return this.initialization.isCurrent(initializationId) && !isOwnerDisposed();
    }

    private void releaseInitialization(int initializationId) {
        this.initialization.finish(initializationId);
    }

    /**
     * Continue UI initialization after Node.js, environment, and HTML preparation completed.
     * Browser creation and Swing/JCEF registration must remain on the EDT.
     */
    private void continueCreateUIComponentsAfterNodeSetup(
            int initializationId,
            NodeDetectionResult nodeResult,
            String htmlContent
    ) {
        if (!isCurrentInitialization(initializationId) || host.getBrowser() != null || browserCleanup.hasPendingCleanup()) {
            return;
        }
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        JPanel mainPanel = host.getMainPanel();
        JBCefBrowser browser = null;

        // The preparation path shows a loading panel; clear it before adding the browser so
        // stale components cannot remain next to the new CENTER component.
        mainPanel.removeAll();

        // nodeResult is the result resolved by the background preparation. A failed discovery
        // result simply skips the version gate, matching the previous fallback behavior.
        if (nodeResult != null && nodeResult.isFound() && nodeResult.getNodeVersion() != null) {
            if (!NodeDetector.isVersionSupported(nodeResult.getNodeVersion())) {
                showVersionErrorPanel(nodeResult.getNodeVersion());
                return;
            }
        }

        // Check JCEF support before creating browser. Keep the precise status
        // so the fallback panel can distinguish a disabled registry flag from
        // a missing runtime or Android Studio's optional JCEF plugin.
        JBCefBrowserFactory.JcefSupportStatus jcefStatus = JBCefBrowserFactory.getJcefSupportStatus();
        if (jcefStatus != JBCefBrowserFactory.JcefSupportStatus.SUPPORTED) {
            LOG.warn("JCEF is not supported in this environment: " + jcefStatus);
            showJcefNotSupportedPanel(jcefStatus);
            return;
        }

        try {
            if (showMissingJawtStartupFailure(null)) {
                return;
            }
            browser = JBCefBrowserFactory.createChatBrowser(host.getOsrHandlerFactory(), windowsOsr);
            // Native creation may pump EDT events. Recheck ownership before publishing it.
            if (!isCurrentInitialization(initializationId) || host.getBrowser() != null || browserCleanup.hasPendingCleanup()) {
                disposeFailedBrowser(browser);
                return;
            }
            JBCefBrowser createdBrowser = browser;
            windowsOsr = windowsOsr && browser.isOffScreenRendering();
            host.setBrowser(createdBrowser);
            host.getHandlerContext().setBrowser(createdBrowser);

            // Register before ExternalNavigationGuard: JBCefClient 2024.1 answers onBeforePopup with
            // the last life-span handler, and this adapter's default false would allow the popup.
            createdBrowser.getJBCefClient().addLifeSpanHandler(new CefLifeSpanHandlerAdapter() {
                /** Records native creation independently of the Java browser wrapper. */
                @Override
                public void onAfterCreated(CefBrowser target) {
                    BrowserBridges currentBridges = bridges;
                    if (currentBridges != null && currentBridges.belongsTo(createdBrowser)
                            && isCurrentBrowser(currentBridges)) {
                        currentBridges.startupProgress.nativeBrowserCreated();
                        logStartupProgress("native_browser_created", currentBridges);
                    }
                }
            }, createdBrowser.getCefBrowser());

            // One registration: JBCefClient 2024.1 keeps only the last handler's answer (see CombinedRequestHandler).
            createdBrowser.getJBCefClient().addRequestHandler(
                    new CombinedRequestHandler(
                            status -> onRendererExit(createdBrowser, status),
                            new UiFontResourceRequestHandler(),
                            new WebviewAssetRequestHandler(host.getHandlerContext().getIdeBackground()),
                            ExternalNavigationGuard.install(createdBrowser)),
                    createdBrowser.getCefBrowser()
            );

            // JCEF JS bridges must be created and registered before loadHTML,
            // because the window.sendToJava / shortcut / clipboard handlers
            // injected in onLoadEnd depend on these JSQuery inject() handles.
            BrowserBridges currentBridges = new BrowserBridges(createdBrowser);
            synchronized (this.bridgeLock) {
                this.bridges = currentBridges;
            }
            currentBridges.jsQuery.addHandler((msg) -> {
                boolean dispatch;
                int pageGeneration;
                String message;
                synchronized (this.bridgeLock) {
                    pageGeneration = currentBridges.getPageGeneration();
                    message = unwrapBridgeMessage(msg, pageGeneration);
                    dispatch = message != null && !host.isDisposed()
                            && this.bridges == currentBridges
                            && currentBridges.isCurrentPage(createdBrowser, pageGeneration)
                            && (!message.startsWith("frontend_ready:")
                                    || currentBridges.startupProgress.acceptFrontendReady(pageGeneration));
                }
                // Dispatch outside bridgeLock: handleJavaScriptMessage serializes on the dispatch
                // gate (MessageDispatchGate), not the host window, and dispose() runs
                // disposeBridges() outside that gate. Keeping bridgeLock and the gate un-nested -
                // bridgeLock is released before dispatch acquires the gate, and dispose acquires
                // the gate only for its short check-and-set (beginTeardown) before releasing it
                // for heavy teardown - avoids any lock-order inversion between the two. A teardown
                // that races this gap is caught by the gate: runInDispatch refuses once
                // beginTeardown has flipped disposed.
                if (dispatch && message.startsWith("recovery_draft_")) {
                    UUID token = recoveryDraftToken;
                    if (token != null && message.equals("recovery_draft_consumed:" + token)) {
                        runOnEventDispatchThread(() -> {
                            if (token.equals(recoveryDraftToken) && isCurrentBrowser(currentBridges)
                                    && currentBridges.isCurrentPage(createdBrowser, pageGeneration)) {
                                recoveryDraftToken = null;
                            }
                        });
                    }
                    RecoveryDraftHandoff pending = pendingHandoff.get();
                    if (pending != null) {
                        pending.handleMessage(message);
                    }
                } else if (dispatch) {
                    host.handleJavaScriptMessage(pageGeneration, message);
                    if (message.startsWith("frontend_ready:") && this.host.isFrontendReady()) {
                        logStartupProgress("frontend_ready", currentBridges);
                        runOnEventDispatchThread(() -> {
                            if (isCurrentBrowser(currentBridges) && currentBridges.isCurrentPage(createdBrowser, pageGeneration)) {
                                currentBridges.cancelReloadStartCheck(pageGeneration);
                                clearStartupFailureNotice(currentBridges, pageGeneration);
                            }
                        });
                    }
                }
                return new JBCefJSQuery.Response(dispatch ? "ok" : "stale");
            });

            currentBridges.clipboardPathQuery.addHandler((msg) -> {
                synchronized (this.bridgeLock) {
                    if (host.isDisposed() || this.bridges != currentBridges
                            || !currentBridges.isCurrentFor(createdBrowser)) {
                        return new JBCefJSQuery.Response("closed");
                    }
                }
                // Clipboard reads can stall on remote/slow clipboards (X11
                // selection IPC). Keep them outside bridgeLock so the message
                // dispatcher and sibling handlers are not blocked behind one
                // slow paste. handleClipboardPathRequest is a pure read and
                // never touches the browser or bridges, so racing a teardown
                // here is harmless — the response is dropped if the browser is
                // gone by the time it returns.
                return handleClipboardPathRequest();
            });

            // Create a dedicated JSQuery for hiding the CCG panel via Shift+Esc
            currentBridges.hidePanelQuery.addHandler((msg) -> {
                synchronized (this.bridgeLock) {
                    if (host.isDisposed() || this.bridges != currentBridges
                            || !currentBridges.isCurrentFor(createdBrowser)) {
                        return new JBCefJSQuery.Response("closed");
                    }
                }
                // Route through the project-aware invoker rather than
                // ApplicationManager.invokeLater: getInstance(project) throws
                // AlreadyDisposedException once the project closes, and the gap
                // between the isDisposed() check above and the EDT callback is
                // exactly when a project teardown can slip in. The helper uses
                // ToolWindowManager.invokeLater, which drops the callback when
                // the project is disposed.
                invokeLaterForToolWindow(() -> {
                    if (host.isDisposed()) {
                        return;
                    }
                    Project project = host.getProject();
                    if (project == null || project.isDisposed()) {
                        return;
                    }
                    ToolWindow toolWindow = ToolWindowManager.getInstance(project).getToolWindow("CCG");
                    if (toolWindow != null && toolWindow.isVisible()) {
                        toolWindow.hide();
                    }
                });
                return new JBCefJSQuery.Response("ok");
            });

            PageLoadKind initialPageLoadKind = consumeNextBrowserPageLoadKind();
            int initialPageGeneration = beginPageLoad(currentBridges, initialPageLoadKind);
            host.activatePageGeneration(initialPageGeneration);
            host.setFrontendReady(false);

            // Register before loadHTML so the first page can establish its bridge. Classic CEF
            // needs JBCefClient's multiplexer. Remote clients replace their raw handler instead, so
            // they keep the direct registration that avoids unreliable browser-keyed dispatch.
            CefLoadHandlerAdapter bridgeLoadHandler = new CefLoadHandlerAdapter() {
                /** Records when the main frame starts loading. */
                @Override
                public void onLoadStart(CefBrowser target, CefFrame frame, CefRequest.TransitionType transitionType) {
                    if (frame.isMain() && isCurrentBrowser(currentBridges)) {
                        // Clear restored page zoom before this document can receive gestures.
                        try {
                            target.setZoomLevel(0);
                        } catch (RuntimeException | LinkageError e) {
                            LOG.warn("[WebviewStartup] Could not reset native page zoom", e);
                        }
                        currentBridges.startupProgress.mainFrameStarted();
                        logStartupProgress("main_frame_started", currentBridges);
                    }
                }

                /** Records frame failures while ignoring cancellations from replaced loads. */
                @Override
                public void onLoadError(CefBrowser target, CefFrame frame, ErrorCode errorCode, String errorText, String failedUrl) {
                    if (frame.isMain() && isCurrentBrowser(currentBridges) && errorCode != ErrorCode.ERR_ABORTED) {
                        currentBridges.startupProgress.mainFrameFailed(errorCode.name());
                        LOG.warn("[WebviewStartup] Main frame load failed: " + currentBridges.startupProgress.describe());
                    }
                }

                @Override
                public void onLoadEnd(CefBrowser cefBrowser, CefFrame frame, int httpStatusCode) {
                    LOG.debug("onLoadEnd called, isMain=" + frame.isMain() + ", url=" + cefBrowser.getURL());

                    if (!frame.isMain() || host.isDisposed()) {
                        return;
                    }

                    String injection;
                    String shiftEscInjection;
                    String clipboardPathInjection;
                    String pageContextInjection;
                    int pageGeneration;
                    PageLoadKind pageLoadKind;
                    synchronized (WebviewInitializer.this.bridgeLock) {
                        if (WebviewInitializer.this.bridges != currentBridges
                                || !currentBridges.isCurrentFor(createdBrowser)) {
                            return;
                        }
                        pageGeneration = currentBridges.getPageGeneration();
                        pageLoadKind = currentBridges.getPageLoadKind();
                        pageContextInjection = buildPageContextInjection(pageGeneration, pageLoadKind);
                        injection = guardPageScript(pageGeneration,
                                buildBridgeInjection(currentBridges.jsQuery.inject(
                                        buildBridgeMessageExpression(pageGeneration))));
                        shiftEscInjection = guardPageScript(pageGeneration,
                                buildShiftEscInjection(
                                        currentBridges.hidePanelQuery.inject("''",
                                                "function() {}",
                                                "function() {}")));
                        clipboardPathInjection = guardPageScript(pageGeneration,
                            "window.getClipboardFilePath = function() {" +
                            "  return new Promise((resolve) => {" +
                            "    " + currentBridges.clipboardPathQuery.inject("''",
                                "function(response) { resolve(response); }",
                                "function(error_code, error_message) { console.error('Failed to get clipboard path:', error_message); resolve(''); }") +
                            "  });" +
                            "};");
                    }

                    currentBridges.startupProgress.mainFrameFinished(httpStatusCode);
                    logStartupProgress("main_frame_finished", currentBridges);
                    try {
                        String runtimeBootstrap = joinRuntimePageBootstrap(
                                pageContextInjection,
                                injection,
                                shiftEscInjection,
                                clipboardPathInjection
                        );
                        cefBrowser.executeJavaScript(runtimeBootstrap, cefBrowser.getURL(), 0);
                        currentBridges.startupProgress.bridgeSubmitted();
                    } catch (Exception | LinkageError e) {
                        LOG.debug("Skipping webview bridge injection after browser disposal: " + e.getMessage(), e);
                        return;
                    }

                    try {
                        // Forward console logs to IDEA console (dev mode only — IPC overhead hurts scroll FPS in production)
                        if (PlatformUtils.isPluginDevMode()) {
                            String consoleForward =
                            "const originalLog = console.log;" +
                            "const originalError = console.error;" +
                            "const originalWarn = console.warn;" +
                            "console.log = function(...args) {" +
                            "  originalLog.apply(console, args);" +
                            "  window.sendToJava(JSON.stringify({type: 'console.log', args: args}));" +
                            "};" +
                            "console.error = function(...args) {" +
                            "  originalError.apply(console, args);" +
                            "  window.sendToJava(JSON.stringify({type: 'console.error', args: args}));" +
                            "};" +
                            "console.warn = function(...args) {" +
                            "  originalWarn.apply(console, args);" +
                            "  window.sendToJava(JSON.stringify({type: 'console.warn', args: args}));" +
                            "};";
                            cefBrowser.executeJavaScript(consoleForward, cefBrowser.getURL(), 0);
                        }

                        injectFrontendConfiguration(cefBrowser, currentBridges, pageGeneration);

                        LOG.debug("onLoadEnd completed, waiting for frontend_ready signal");
                    } catch (Exception | LinkageError e) {
                        LOG.debug("Skipping webview initialization after browser disposal: " + e.getMessage(), e);
                    }
                }
            };
            JBCefBrowserFactory.addLoadHandler(createdBrowser, bridgeLoadHandler);

            // At this point the JSQuery bridges and the LoadHandler are both
            // registered, so it is safe to load the HTML - the first frame's
            // onLoadEnd will fire and inject the sendToJava bridge as expected.
            createdBrowser.loadHTML(htmlContent);
            scheduleBridgeInjectionRetries(createdBrowser, currentBridges, initialPageGeneration);

            JComponent browserComponent = createdBrowser.getComponent();

            // Set webview container background color to prevent white flash before HTML loads.
            browserComponent.setBackground(ThemeConfigService.getBackgroundColor());

            // Add drag-and-drop support - get full file paths
            new DropTarget(browserComponent, new DropTargetAdapter() {
                @Override
                public void drop(DropTargetDropEvent dtde) {
                    try {
                        dtde.acceptDrop(DnDConstants.ACTION_COPY);
                        Transferable transferable = dtde.getTransferable();

                        if (transferable.isDataFlavorSupported(DataFlavor.javaFileListFlavor)) {
                            @SuppressWarnings("unchecked")
                            List<File> files = (List<File>) transferable.getTransferData(DataFlavor.javaFileListFlavor);

                            if (!files.isEmpty()) {
                                JsonArray jsonArray = new JsonArray();
                                for (File file : files) {
                                    jsonArray.add(file.getAbsolutePath());
                                }

                                LOG.debug("Dropped " + files.size() + " file(s)");

                                String jsCode = String.format(
                                    "if (window.handleFilePathFromJava) { window.handleFilePathFromJava(%s); }",
                                    jsonArray.toString()
                                );
                                createdBrowser.getCefBrowser().executeJavaScript(
                                        jsCode, createdBrowser.getCefBrowser().getURL(), 0);
                            }
                            dtde.dropComplete(true);
                            return;
                        }
                    } catch (Exception ex) {
                        LOG.warn("Drop error: " + ex.getMessage(), ex);
                    }
                    dtde.dropComplete(false);
                }
            });

            if (!isCurrentInitialization(initializationId) || host.getBrowser() != createdBrowser) {
                disposeFailedBrowser(createdBrowser);
                return;
            }
            mainPanel.add(browserComponent, BorderLayout.CENTER);
            mainPanel.revalidate();
            mainPanel.repaint();
            host.getWebviewWatchdog().resetTimestamps();
            host.getWebviewWatchdog().setFrameRecoveryHandler(isLocalWindowsChat() ? this::recoverFrozenFrame : null);
            host.getWebviewWatchdog().start();
            LOG.info("Webview browser attached, initializerId=" + System.identityHashCode(this)
                    + ", browserId=" + System.identityHashCode(createdBrowser)
                    + ", pageGeneration=" + initialPageGeneration);

        } catch (IllegalStateException e) {
            if (!finishFailedInitialization(browser, initializationId)) {
                return;
            }
            if (e.getMessage() != null && e.getMessage().contains("JCEF")) {
                LOG.error("JCEF initialization failed: " + e.getMessage(), e);
                showJcefNotSupportedPanel(JBCefBrowserFactory.JcefSupportStatus.UNAVAILABLE);
            } else {
                LOG.error("Failed to create UI components: " + e.getMessage(), e);
                showErrorPanel();
            }
        } catch (NullPointerException e) {
            if (!finishFailedInitialization(browser, initializationId)) {
                return;
            }
            String msg = e.getMessage();
            if (msg != null && msg.contains("isNull") && msg.contains("robj")) {
                LOG.error("JCEF remote mode incompatibility: " + e.getMessage(), e);
                showJcefRemoteModeErrorPanel();
            } else {
                LOG.error("Failed to create UI components (NPE): " + e.getMessage(), e);
                showErrorPanel();
            }
        } catch (Exception e) {
            if (!finishFailedInitialization(browser, initializationId)) {
                return;
            }
            LOG.error("Failed to create UI components: " + e.getMessage(), e);
            showErrorPanel();
        } catch (LinkageError e) {
            if (!finishFailedInitialization(browser, initializationId)) {
                return;
            }
            // Platform/JBR binary mismatch (e.g. Android Studio 2026.x whose
            // bundled JBR lacks JCefAppConfig.isRemoteEnabled()) throws Error,
            // not Exception - it must not crash the EDT with a blank panel.
            LOG.error("JCEF binary incompatibility: " + e.getMessage(), e);
            JBCefBrowserFactory.JcefSupportStatus status = JBCefBrowserFactory.isJbrMissingJcefRemoteApi()
                    ? JBCefBrowserFactory.JcefSupportStatus.OUTDATED_JBR
                    : JBCefBrowserFactory.JcefSupportStatus.UNAVAILABLE;
            showJcefNotSupportedPanel(status);
        }
    }

    private enum InitializationStatus {
        READY,
        INVALID_NODE_PATH,
        WAIT_FOR_EXTRACTION,
        RETRY_ENVIRONMENT,
        ENVIRONMENT_UNAVAILABLE,
        FAILURE
    }

    private static final class InitializationResult {
        private final InitializationStatus status;
        private final NodeDetectionResult nodeResult;
        private final String htmlContent;
        private final String nodePath;
        private final String errorMessage;

        private InitializationResult(
                InitializationStatus status,
                NodeDetectionResult nodeResult,
                String htmlContent,
                String nodePath,
                String errorMessage
        ) {
            this.status = status;
            this.nodeResult = nodeResult;
            this.htmlContent = htmlContent;
            this.nodePath = nodePath;
            this.errorMessage = errorMessage;
        }

        private static InitializationResult ready(NodeDetectionResult nodeResult, String htmlContent) {
            return new InitializationResult(
                    InitializationStatus.READY, nodeResult, htmlContent, null, null);
        }

        private static InitializationResult invalidNodePath(String nodePath, String errorMessage) {
            return new InitializationResult(
                    InitializationStatus.INVALID_NODE_PATH, null, null, nodePath, errorMessage);
        }

        private static InitializationResult waitForExtraction() {
            return new InitializationResult(
                    InitializationStatus.WAIT_FOR_EXTRACTION, null, null, null, null);
        }

        private static InitializationResult retryEnvironment() {
            return new InitializationResult(
                    InitializationStatus.RETRY_ENVIRONMENT, null, null, null, null);
        }

        private static InitializationResult environmentUnavailable() {
            return new InitializationResult(
                    InitializationStatus.ENVIRONMENT_UNAVAILABLE, null, null, null, null);
        }

        private static InitializationResult failure(String errorMessage) {
            return new InitializationResult(
                    InitializationStatus.FAILURE, null, null, null, errorMessage);
        }
    }

    private void scheduleBridgeInjectionRetries(
            JBCefBrowser browser,
            BrowserBridges currentBridges,
            int pageGeneration
    ) {
        boolean scheduled = currentBridges.startBridgeInjectionRetriesIfAbsent(
                pageGeneration,
                () -> shouldRunBridgeInjectionRetries(
                        host.isDisposed(), host.isFrontendReady(), host.isWebviewActive()),
                attempt -> injectBridgeFallback(browser, currentBridges, pageGeneration, attempt));
        if (!scheduled) {
            if (!host.isFrontendReady() && !host.isWebviewActive()) {
                LOG.debug("[JCEF] Bridge injection retries paused while webview is inactive");
            }
            return;
        }
        LOG.info("[JCEF] Scheduled fallback bridge injection retries until frontend readiness");
    }

    static boolean shouldRunBridgeInjectionRetries(
            boolean disposed,
            boolean frontendReady,
            boolean webviewActive
    ) {
        return !disposed && !frontendReady && webviewActive;
    }

    /** Restore the renderer bridge when a previously hidden tab becomes active. */
    public void onTabActivated() {
        if (host.isDisposed() || !host.isWebviewActive()) {
            return;
        }

        JBCefBrowser currentBrowser;
        BrowserBridges currentBridges;
        int currentPageGeneration;
        synchronized (this.bridgeLock) {
            currentBrowser = host.getBrowser();
            currentBridges = this.bridges;
            if (currentBrowser == null || currentBridges == null
                    || !currentBridges.isCurrentFor(currentBrowser)) {
                return;
            }
            currentPageGeneration = currentBridges.getPageGeneration();
        }
        // Remote JCEF can replace a hidden page without onLoadEnd. Backend readiness then
        // describes the old document, so restore the idempotent bootstrap before trusting it.
        injectBridgeFallback(currentBrowser, currentBridges, currentPageGeneration, 0);
        scheduleBridgeInjectionRetries(currentBrowser, currentBridges, currentPageGeneration);
    }

    private int beginPageLoad(BrowserBridges expectedBridges, PageLoadKind pageLoadKind) {
        synchronized (this.bridgeLock) {
            if (this.bridges != expectedBridges) {
                throw new IllegalStateException("Cannot load a page for stale browser bridges");
            }
            int nextPageGeneration = nextPageGeneration();
            expectedBridges.beginPageLoad(nextPageGeneration, pageLoadKind);
            return nextPageGeneration;
        }
    }

    private int invalidateCurrentPage() {
        synchronized (this.bridgeLock) {
            int nextPageGeneration = nextPageGeneration();
            if (this.bridges != null) {
                this.bridges.beginPageLoad(nextPageGeneration, PageLoadKind.INITIAL_LOAD);
            }
            return nextPageGeneration;
        }
    }

    int nextPageGeneration() {
        synchronized (this.bridgeLock) {
            this.pageGeneration += 1;
            return this.pageGeneration;
        }
    }

    static int bridgeInjectionRetryDelayMs(int attempt) {
        return attempt <= BRIDGE_INJECTION_FAST_RETRY_ATTEMPTS
                ? BRIDGE_INJECTION_FAST_RETRY_INTERVAL_MS
                : BRIDGE_INJECTION_SLOW_RETRY_INTERVAL_MS;
    }

    /**
     * Android Studio's remote JCEF can render loadHTML without delivering the
     * browser-scoped onLoadEnd callback. Retry the minimum bootstrap directly
     * in the active page so the frontend can establish its Java bridge and
     * request dependency status. The timer stops as soon as frontend_ready is
     * received. Retries slow down after the initial five-second startup window.
     */
    private boolean injectBridgeFallback(
            JBCefBrowser browser,
            BrowserBridges currentBridges,
            int pageGeneration,
            int attempt
    ) {
        String bridgeInjection;
        String shiftEscInjection;
        String clipboardPathInjection;
        String pageContextInjection;
        PageLoadKind pageLoadKind;
        synchronized (this.bridgeLock) {
            if (this.bridges != currentBridges
                    || !currentBridges.isCurrentPage(browser, pageGeneration)) {
                return false;
            }
            pageLoadKind = currentBridges.getPageLoadKind();
            pageContextInjection = buildPageContextInjection(pageGeneration, pageLoadKind);
            bridgeInjection = guardPageScript(pageGeneration,
                    buildBridgeInjection(currentBridges.jsQuery.inject(
                            buildBridgeMessageExpression(pageGeneration))));
            shiftEscInjection = guardPageScript(pageGeneration,
                    buildShiftEscInjection(
                            currentBridges.hidePanelQuery.inject("''",
                                    "function() {}",
                                    "function() {}")));
            clipboardPathInjection = guardPageScript(pageGeneration,
                    "window.getClipboardFilePath = function() {" +
                    "  return new Promise((resolve) => {" +
                    "    " + currentBridges.clipboardPathQuery.inject("''",
                            "function(response) { resolve(response); }",
                            "function(error_code, error_message) { console.error('Failed to get clipboard path:', error_message); resolve(''); }") +
                    "  });" +
                    "};");
        }

        try {
            CefBrowser cefBrowser = browser.getCefBrowser();
            String url = cefBrowser.getURL();
            String runtimeBootstrap = joinRuntimePageBootstrap(
                    pageContextInjection,
                    bridgeInjection,
                    shiftEscInjection,
                    clipboardPathInjection
            );
            cefBrowser.executeJavaScript(runtimeBootstrap, url, 0);
            currentBridges.startupProgress.bridgeSubmitted();

            injectFrontendConfiguration(cefBrowser, currentBridges, pageGeneration);
            if (attempt == 1) {
                logStartupProgress("fallback_bridge_submitted", currentBridges);
            }
            return true;
        } catch (Exception e) {
            LOG.debug("Fallback bridge injection failed on attempt " + attempt + ": " + e.getMessage(), e);
            return true;
        } catch (LinkageError e) {
            LOG.warn("Fallback bridge injection is unavailable: " + e.getMessage(), e);
            return false;
        }
    }

    private void onRendererExit(JBCefBrowser browser, TerminationStatus status) {
        BrowserBridges owner = this.bridges;
        if (owner == null || !owner.belongsTo(browser) || !isCurrentBrowser(owner)) {
            return;
        }
        int generation = owner.getPageGeneration();
        WebviewWatchdog watchdog = host.getWebviewWatchdog();
        LOG.warn("[WebviewWatchdog] renderer_terminated status=" + status
                + ", browserId=" + System.identityHashCode(browser) + ", generation=" + generation
                + ", " + watchdog.describeHealth());
        watchdog.rendererTerminated(() -> isCurrentBrowser(owner) && owner.isCurrentPage(browser, generation));
    }

    private boolean isCurrentBrowser(BrowserBridges currentBridges) {
        return !isOwnerDisposed() && this.bridges == currentBridges
                && this.host.getBrowser() == currentBridges.browser;
    }

    private void logStartupProgress(String milestone, BrowserBridges currentBridges) {
        LOG.info("[WebviewStartup] " + milestone
                + ", browserId=" + System.identityHashCode(currentBridges.browser)
                + ", cefState=" + JcefStartupDiagnostics.runtimeState()
                + ", " + currentBridges.startupProgress.describe());
    }

    private boolean showMissingJawtStartupFailure(JBCefBrowser browser) {
        Throwable failure = JcefStartupDiagnostics.missingJawtStartupFailure();
        if (failure == null) {
            return false;
        }
        // A failed global startup future cannot be repaired by reloading or recreating a page.
        LOG.warn("[WebviewStartup] In-process JCEF could not load JAWT; restart required. " + HtmlLoader.describeHost(), failure);
        this.host.getWebviewWatchdog().stop();
        disposeFailedBrowser(browser);
        if (!isOwnerDisposed()) {
            replaceMainContent(ErrorPanelBuilder.buildSimple(
                    ClaudeCodeGuiBundle.message("toolwindow.jcefJawtStartupFailed"),
                    ClaudeCodeGuiBundle.message("toolwindow.jcefJawtStartupFailedSolution")));
        }
        return true;
    }

    /** Shows a retry notice after bounded recovery without hiding a browser that may still start. */
    public void showStartupFailureNotice() {
        runOnEventDispatchThread(() -> {
            BrowserBridges currentBridges = this.bridges;
            if (currentBridges == null || !isCurrentBrowser(currentBridges)
                    || this.host.isFrontendReady()) {
                return;
            }
            if (showMissingJawtStartupFailure(currentBridges.browser) || currentBridges.startupFailureNotice != null) {
                return;
            }
            int pageGeneration = currentBridges.getPageGeneration();
            Throwable nativeFailure = JcefStartupDiagnostics.nativeStartupFailure();
            String details = "[WebviewStartup] Recovery exhausted, " + HtmlLoader.describeHost()
                    + ", cefState=" + JcefStartupDiagnostics.runtimeState()
                    + ", browserClass=" + currentBridges.browser.getCefBrowser().getClass().getName()
                    + ", " + currentBridges.startupProgress.describe();
            if (nativeFailure == null) {
                LOG.warn(details);
            } else {
                LOG.warn(details, nativeFailure);
            }
            JPanel notice = ErrorPanelBuilder.buildRetryNotice(
                    ClaudeCodeGuiBundle.message("toolwindow.webviewStartupFailed"),
                    ClaudeCodeGuiBundle.message("toolwindow.webviewStartupFailedSolution"),
                    ClaudeCodeGuiBundle.message("toolwindow.webviewStartupRetry"),
                    () -> {
                        if (isCurrentBrowser(currentBridges) && !this.host.isFrontendReady()) {
                            this.host.getWebviewWatchdog().markTabActivated();
                            recreateWebview("startup_retry");
                        }
                    });
            currentBridges.startupFailureNotice = notice;
            // Keep the native component attached: a slow runtime can still complete, and the
            // fallback timer must remain able to bootstrap it without another IDE restart.
            this.host.getMainPanel().add(notice, BorderLayout.NORTH);
            this.host.getMainPanel().revalidate();
            this.host.getMainPanel().repaint();
            // The ready callback can race with notice creation on a native thread.
            clearStartupFailureNotice(currentBridges, pageGeneration);
        });
    }

    private void clearStartupFailureNotice(BrowserBridges currentBridges, int pageGeneration) {
        JPanel notice = currentBridges.startupFailureNotice;
        if (notice == null || !isCurrentBrowser(currentBridges)
                || !currentBridges.isCurrentPage(currentBridges.browser, pageGeneration)
                || !this.host.isFrontendReady()) {
            return;
        }
        currentBridges.startupFailureNotice = null;
        this.host.getMainPanel().remove(notice);
        this.host.getMainPanel().revalidate();
        this.host.getMainPanel().repaint();
    }

    static String buildShiftEscInjection(String hidePanelInvocation) {
        return "if (!window.__ccgShiftEscInstalled) {" +
                "  window.__ccgShiftEscInstalled = true;" +
                "  document.addEventListener('keydown', function(e) {" +
                "    if (e.key === 'Escape' && e.shiftKey) {" +
                "      e.preventDefault();" +
                "      e.stopPropagation();" +
                "      " + hidePanelInvocation +
                "    }" +
                "  }, true);" +
                "}";
    }

    static String buildBridgeInjection(String queryInvocation) {
        return "window.sendToJava = function(msg) { " + queryInvocation + " };"
                + "if (typeof window.__ccgOnBridgeReady === 'function') {"
                + "  window.__ccgOnBridgeReady();"
                + "}";
    }

    static String buildBridgeMessageExpression(int pageGeneration) {
        return "'__CCG_PAGE_GENERATION__:" + pageGeneration + ":' + String(msg)";
    }

    /**
     * Establishes the Java-owned runtime page context before any bridge function is exposed.
     * Repeated fallback injections for the same generation are idempotent so they cannot reset
     * the recovery-applied marker after React consumes the authoritative backend state.
     */
    static String buildPageContextInjection(int pageGeneration, PageLoadKind pageLoadKind) {
        boolean authoritativeRecovery = pageLoadKind.authoritativeRecovery;
        return "if (window.__CCG_PAGE_GENERATION__ !== " + pageGeneration
                + " || window.__CCGUI_PAGE_CONTEXT_READY__ !== true) {"
                + "window.__CCG_PAGE_GENERATION__ = " + pageGeneration + ";"
                + "window.__CCGUI_PAGE_LOAD_KIND__ = '" + pageLoadKind.wireName + "';"
                + "window.__CCGUI_RECOVERY_RELOAD__ = " + authoritativeRecovery + ";"
                + "window.__CCGUI_RECOVERY_STATE_APPLIED__ = " + !authoritativeRecovery + ";"
                + "window.__CCGUI_PAGE_CONTEXT_READY__ = true;"
                + "};";
    }

    /**
     * Joins runtime context and guarded bridge scripts into one renderer invocation so the
     * bridge can never become visible before its generation and recovery context.
     */
    static String joinRuntimePageBootstrap(String pageContext, String... guardedScripts) {
        return pageContext + String.join("", guardedScripts);
    }

    private PageLoadKind consumeNextBrowserPageLoadKind() {
        synchronized (this.bridgeLock) {
            PageLoadKind pageLoadKind = this.nextBrowserPageLoadKind;
            this.nextBrowserPageLoadKind = PageLoadKind.INITIAL_LOAD;
            return pageLoadKind;
        }
    }

    private PageLoadKind recoveryPageLoadKind() {
        return recoveryPageLoadKind(host.hasEverBeenFrontendReady());
    }

    static PageLoadKind recoveryPageLoadKind(boolean hasEverBeenFrontendReady) {
        return hasEverBeenFrontendReady
                ? PageLoadKind.RUNTIME_RECOVERY
                : PageLoadKind.STARTUP_RETRY;
    }

    /** Returns whether the active page is recovering state after having reached frontend readiness. */
    public boolean isRuntimeRecoveryPage() {
        synchronized (this.bridgeLock) {
            return this.bridges != null
                    && this.bridges.getPageLoadKind() == PageLoadKind.RUNTIME_RECOVERY;
        }
    }

    static String unwrapBridgeMessage(String message, int expectedPageGeneration) {
        String prefix = "__CCG_PAGE_GENERATION__:" + expectedPageGeneration + ":";
        if (message == null || !message.startsWith(prefix)) {
            return null;
        }
        return message.substring(prefix.length());
    }

    static String guardPageScript(int pageGeneration, String script) {
        return "if (window.__CCG_PAGE_GENERATION__ === " + pageGeneration + ") {"
                + script
                + "}";
    }

    private void injectFrontendConfiguration(
            CefBrowser cefBrowser,
            BrowserBridges currentBridges,
            int pageGeneration
    ) {
        String idempotentConfigurationScript = currentBridges.getOrCreateConfigurationScript(
                pageGeneration,
                () -> buildFrontendConfigurationScript(pageGeneration));
        if (idempotentConfigurationScript == null) {
            return;
        }
        cefBrowser.executeJavaScript(
                guardPageScript(pageGeneration, idempotentConfigurationScript),
                cefBrowser.getURL(),
                0);
        LOG.debug("[WebviewConfigSync] Frontend configuration injected");
    }

    private String buildFrontendConfigurationScript(int pageGeneration) {
        String editorFontConfig = FontConfigService.getEditorFontConfigJson();
        String uiFontConfig = FontConfigService.getResolvedUiFontConfigJson(
                host.getHandlerContext().getSettingsService());
        String codeFontConfig = FontConfigService.getResolvedCodeFontConfigJson(
                host.getHandlerContext().getSettingsService());
        String languageConfig = LanguageConfigService.getLanguageConfigJson(
                host.getHandlerContext().getSettingsService());

        return WebviewConfigurationScript.build(
                pageGeneration, editorFontConfig, uiFontConfig, codeFontConfig, languageConfig);
    }

    private JBCefJSQuery.Response handleClipboardPathRequest() {
        try {
            LOG.debug("Clipboard path request received");
            Clipboard clipboard = Toolkit.getDefaultToolkit().getSystemClipboard();
            Transferable contents = clipboard.getContents(null);

            if (contents != null && contents.isDataFlavorSupported(DataFlavor.javaFileListFlavor)) {
                @SuppressWarnings("unchecked")
                List<File> files = (List<File>) contents.getTransferData(DataFlavor.javaFileListFlavor);

                if (!files.isEmpty()) {
                    File file = files.get(0);
                    String filePath = file.getAbsolutePath();
                    LOG.debug("Returning file path from clipboard: " + filePath);
                    return new JBCefJSQuery.Response(filePath);
                }
            }
            LOG.debug("No file in clipboard");
            return new JBCefJSQuery.Response("");
        } catch (Exception ex) {
            LOG.warn("Error getting clipboard path: " + ex.getMessage());
            return new JBCefJSQuery.Response("");
        }
    }

    private boolean finishFailedInitialization(JBCefBrowser browser, int initializationId) {
        disposeFailedBrowser(browser);
        if (!isCurrentInitialization(initializationId)) {
            return false;
        }
        if (browserCleanup.hasPendingCleanup()) {
            showWebviewRecoveryFailedPanel();
            return false;
        }
        return !showMissingJawtStartupFailure(null);
    }

    private void disposeFailedBrowser(JBCefBrowser browser) {
        if (browser == null) {
            return;
        }

        browserCleanup.retain(browser);
        BrowserBridges currentBridges;
        synchronized (this.bridgeLock) {
            currentBridges = this.bridges;
            if (currentBridges != null && currentBridges.belongsTo(browser)) {
                this.bridges = null;
            } else {
                currentBridges = null;
            }
        }
        try {
            if (host.getBrowser() == browser) {
                // Detach before native query disposal can pump callbacks into the host.
                host.getHandlerContext().setBrowser(null);
                host.setBrowser(null);
                host.setFrontendReady(false);
            }
        } finally {
            try {
                if (currentBridges != null) {
                    currentBridges.dispose();
                }
            } finally {
                browserCleanup.dispose(browser);
            }
        }
    }

    /** Final native cleanup also retries browsers quarantined by an earlier initialization failure. */
    public void disposeBrowsers(JBCefBrowser currentBrowser) {
        browserCleanup.retain(currentBrowser);
        browserCleanup.retry();
    }

    /** Evaluated on the EDT before the watchdog spends a recovery attempt. */
    public boolean canRecoverWebview() {
        return !isOwnerDisposed() && pendingHandoff.get() == null
                && (!SystemInfo.isWindows || !host.getHandlerContext().isSessionTransitionPending())
                && !initialization.isInProgress() && !browserCleanup.hasPendingCleanup();
    }

    public boolean isLocalWindowsChat() {
        JBCefBrowser browser = host.getBrowser();
        return SystemInfo.isWindows && browser != null
                && !JBCefBrowserFactory.isRemoteDevelopmentBrowser(browser.getCefBrowser());
    }

    /** An explicit native-menu retry remains available even after automatic recovery stops. */
    public void recoverInCompatibilityMode() {
        recoverChatSurface(WebviewWatchdog.FrameRecovery.COMPATIBILITY, true);
    }

    private void recoverFrozenFrame(WebviewWatchdog.FrameRecovery action) {
        recoverChatSurface(action, false);
    }

    private void recoverChatSurface(WebviewWatchdog.FrameRecovery action, boolean manual) {
        BrowserBridges owner = bridges;
        HandlerContext context = host.getHandlerContext();
        long transition = context.getSessionTransitionGeneration();
        if (owner == null || !canRecoverWebview() || !isCurrentBrowser(owner) || !isLocalWindowsChat()
                || !host.isWebviewActive()) {
            return;
        }
        if (!manual && action == WebviewWatchdog.FrameRecovery.COMPATIBILITY && owner.browser.isOffScreenRendering()) {
            if (host.getWebviewWatchdog().commitFrameRecovery(action)) {
                LOG.warn("[WebviewWatchdog] Automatic frame recovery exhausted on an OSR surface");
            }
            return;
        }
        int generation = owner.getPageGeneration();
        ClaudeSession session = context.getSession();
        String epoch = session != null ? session.getRuntimeSessionEpoch() : null;
        if (!host.isFrontendReady()) {
            if (manual) {
                applyFrameRecovery(action, true, recoveryDraftToken);
            }
            return;
        }

        // Ask the still-responsive JS thread to flush the editor without waiting for rAF.
        // Never dispose a JSQuery inside its own callback, nor wait for the renderer on the EDT.
        RecoveryDraftHandoff handoff = new RecoveryDraftHandoff();
        if (!pendingHandoff.compareAndSet(null, handoff)) {
            return;
        }
        BooleanSupplier stillCurrent = () -> !isOwnerDisposed() && isCurrentBrowser(owner)
                && owner.isCurrentPage(owner.browser, generation) && host.isWebviewActive()
                && !context.isSessionTransitionPending() && transition == context.getSessionTransitionGeneration()
                && session == context.getSession() && (session == null || Objects.equals(epoch, session.getRuntimeSessionEpoch()));
        handoff.awaitDraft(this::invokeLaterForToolWindow, token -> {
            try {
                if (!stillCurrent.getAsBoolean()) {
                    return;
                }
                if (!handoff.canProceed(manual, this::confirmWithoutDraft)) {
                    if (manual && handoff.cancelled) {
                        Messages.showInfoMessage(host.getProject(),
                                ClaudeCodeGuiBundle.message("action.recoverChatInCompatibilityMode.busy"),
                                ClaudeCodeGuiBundle.message("action.recoverChatInCompatibilityMode.text"));
                    }
                    return;
                }
            } finally {
                pendingHandoff.compareAndSet(handoff, null);
            }
            // A native confirmation dialog pumps EDT events. Recheck ownership after it closes.
            if (stillCurrent.getAsBoolean() && canRecoverWebview()
                    && (manual || host.getWebviewWatchdog().commitFrameRecovery(action))) {
                applyFrameRecovery(action, manual, token);
            }
        }, error -> {
            pendingHandoff.compareAndSet(handoff, null);
            LOG.warn("[WebviewWatchdog] Unable to schedule draft handoff", error);
        });
        try {
            CefBrowser cef = owner.browser.getCefBrowser();
            cef.executeJavaScript(handoff.script(generation, action == WebviewWatchdog.FrameRecovery.RELOAD), cef.getURL(), 0);
        } catch (RuntimeException | LinkageError e) {
            LOG.warn("[WebviewWatchdog] Could not request the live chat draft", e);
            handoff.ready.complete(null);
        }
    }

    private boolean confirmWithoutDraft() {
        return Messages.showDialog(host.getProject(),
                ClaudeCodeGuiBundle.message("action.recoverChatInCompatibilityMode.unsaved"),
                ClaudeCodeGuiBundle.message("action.recoverChatInCompatibilityMode.text"),
                new String[]{Messages.getYesButton(), Messages.getCancelButton()}, 1, Messages.getWarningIcon()) == 0;
    }

    private void applyFrameRecovery(WebviewWatchdog.FrameRecovery action, boolean manual, UUID token) {
        // A failed reload can immediately escalate to a new browser without sessionStorage.
        recoveryDraftToken = token;
        if (action == WebviewWatchdog.FrameRecovery.RELOAD) {
            reloadWebview("watchdog_reload");
            return;
        }
        if (action == WebviewWatchdog.FrameRecovery.COMPATIBILITY) {
            windowsOsr = true;
        }
        recreateWebview(manual ? "manual_osr" : windowsOsr ? "watchdog_osr" : "watchdog_recreate");
    }

    /** Only an opaque ticket crosses the bridge. A late or foreign acknowledgment cannot win. */
    static final class RecoveryDraftHandoff {
        final UUID token = UUID.randomUUID();
        final CompletableFuture<UUID> ready = new CompletableFuture<>();
        volatile boolean cancelled;

        void awaitDraft(Consumer<Runnable> scheduler, Consumer<UUID> finish, Consumer<Throwable> failed) {
            ready.completeOnTimeout(null, 3, TimeUnit.SECONDS)
                    .thenAccept(result -> scheduler.accept(() -> finish.accept(result)))
                    .exceptionally(error -> {
                        failed.accept(error);
                        return null;
                    });
        }

        boolean canProceed(boolean manual, BooleanSupplier confirmWithoutDraft) {
            if (cancelled || !ready.isDone()) {
                return false;
            }
            // A timeout or a denied cache must never silently discard a live editor.
            return ready.getNow(null) != null || (manual && confirmWithoutDraft.getAsBoolean() && !cancelled);
        }

        String script(int generation, boolean reload) {
            return guardPageScript(generation, "window.__ccguiPrepareRecoveryDraft?.('" + token + "'," + reload + ");");
        }

        void handleMessage(String message) {
            if (("recovery_draft_ready:" + token).equals(message)) {
                ready.complete(token);
            } else if (("recovery_draft_cancelled:" + token).equals(message)) {
                // An edit can still arrive after acknowledgement while the EDT is busy.
                cancelled = true;
                ready.complete(null);
            }
        }
    }

    /**
     * Replace the main panel's CENTER content, then force a layout refresh.
     * All show*Panel helpers must go through this to avoid stale loading/error panels
     * lingering when called from async callbacks (invokeLater).
     */
    private void replaceMainContent(JPanel newPanel) {
        JPanel mainPanel = host.getMainPanel();
        mainPanel.removeAll();
        mainPanel.add(newPanel, BorderLayout.CENTER);
        mainPanel.revalidate();
        mainPanel.repaint();
    }

    public void showErrorPanel() {
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        String nodePath = knownNodePath(claudeSDKBridge);
        String message = ClaudeCodeGuiBundle.message(
            "error.nodeNotFound.message", nodePath);

        JPanel errorPanel = ErrorPanelBuilder.build(
            ClaudeCodeGuiBundle.message("error.nodeNotFound.title"),
            message,
            nodePath,
            this::handleNodePathSave
        );
        replaceMainContent(errorPanel);
    }

    private void showVersionErrorPanel(String currentVersion) {
        ClaudeSDKBridge claudeSDKBridge = host.getClaudeSDKBridge();
        int minVersion = NodeDetector.MIN_NODE_MAJOR_VERSION;
        String nodePath = knownNodePath(claudeSDKBridge);
        String message = ClaudeCodeGuiBundle.message(
            "error.nodeVersionTooOld.message", currentVersion, String.valueOf(minVersion), nodePath);

        JPanel errorPanel = ErrorPanelBuilder.build(
            ClaudeCodeGuiBundle.message("error.nodeVersionTooOld.title"),
            message,
            nodePath,
            this::handleNodePathSave
        );
        replaceMainContent(errorPanel);
    }

    private static String knownNodePath(ClaudeSDKBridge claudeSDKBridge) {
        String nodePath = claudeSDKBridge.getCachedNodePath();
        return nodePath == null || nodePath.trim().isEmpty() ? "node" : nodePath;
    }

    private void showInvalidNodePathPanel(String path, String errMsg) {
        String message = "Saved Node.js path is not available: " + path + "\n\n" +
            (errMsg != null ? errMsg + "\n\n" : "") +
            "Please save a valid Node.js path below.";

        JPanel errorPanel = ErrorPanelBuilder.build(
            "Node.js Path Unavailable",
            message,
            path,
            this::handleNodePathSave
        );
        replaceMainContent(errorPanel);
    }

    private void showJcefNotSupportedPanel(JBCefBrowserFactory.JcefSupportStatus status) {
        // Terminal state: JCEF is unavailable, so the watchdog has no webview to
        // monitor. Stop it to avoid spurious recovery cycles after the user
        // enables JCEF (which requires a restart anyway).
        host.getWebviewWatchdog().stop();
        String title;
        String solution;
        switch (status) {
            case DISABLED_BY_REGISTRY:
                JPanel disabledPanel = ErrorPanelBuilder.buildCenteredPanel(
                        "⚠️",
                        ClaudeCodeGuiBundle.message("toolwindow.jcefDisabled"),
                        ClaudeCodeGuiBundle.message("toolwindow.jcefDisabledSolution"),
                        ClaudeCodeGuiBundle.message("toolwindow.jcefEnableAction"),
                        this::enableJcefAndShowRestartPanel
                );
                replaceMainContent(disabledPanel);
                return;
            case OUTDATED_JBR:
                title = ClaudeCodeGuiBundle.message("toolwindow.jcefOutdatedJbr");
                solution = ClaudeCodeGuiBundle.message("toolwindow.jcefOutdatedJbrSolution");
                break;
            case ANDROID_STUDIO_PLUGIN_MISSING:
                title = ClaudeCodeGuiBundle.message("toolwindow.jcefPluginMissing");
                solution = ClaudeCodeGuiBundle.message("toolwindow.jcefPluginMissingSolution");
                break;
            default:
                title = ClaudeCodeGuiBundle.message("toolwindow.jcefNotInstalled");
                solution = ClaudeCodeGuiBundle.message("toolwindow.jcefNotInstalledSolution");
                break;
        }
        JPanel panel = ErrorPanelBuilder.buildCenteredPanel("⚠️", title, solution);
        replaceMainContent(panel);
    }

    private void enableJcefAndShowRestartPanel() {
        if (!JBCefBrowserFactory.enableJcefInRegistry()) {
            LOG.warn("Could not enable JCEF in the IDE registry");
            return;
        }
        JPanel panel = ErrorPanelBuilder.buildCenteredPanel(
                "✓",
                ClaudeCodeGuiBundle.message("toolwindow.jcefRestartRequired"),
                ClaudeCodeGuiBundle.message("toolwindow.jcefRestartRequiredSolution")
        );
        replaceMainContent(panel);
    }

    private void showJcefRemoteModeErrorPanel() {
        // Terminal state: the remote CefServer process is unhealthy, so every
        // reload/recreate against it will keep throwing the same NPE (JBR-9234,
        // out-of-process JCEF on IntelliJ 2025.2+ / JCEF 144). Stop the watchdog
        // so it does not loop back into recreate every cooldown and re-flash this
        // panel. The offered action disables out-of-process JCEF in the Registry
        // — the documented workaround — after which an IDE restart initialises
        // JCEF in-process and the message router stops throwing.
        host.getWebviewWatchdog().stop();
        JPanel panel = ErrorPanelBuilder.buildCenteredPanel(
            "⚠️",
            ClaudeCodeGuiBundle.message("toolwindow.jcefRemoteError"),
            ClaudeCodeGuiBundle.message("toolwindow.jcefRemoteSolution"),
            ClaudeCodeGuiBundle.message("toolwindow.jcefRemoteAction"),
            this::disableOutOfProcessJcefAndShowRestartPanel
        );
        replaceMainContent(panel);
    }

    private void disableOutOfProcessJcefAndShowRestartPanel() {
        if (!JBCefBrowserFactory.disableOutOfProcessJcefInRegistry()) {
            LOG.warn("Could not disable out-of-process JCEF in the IDE registry");
            // The button must not appear to do nothing: show the manual
            // VM-option fallback so the user can still apply the workaround.
            JPanel failedPanel = ErrorPanelBuilder.buildCenteredPanel(
                    "⚠️",
                    ClaudeCodeGuiBundle.message("toolwindow.jcefRemoteActionFailedTitle"),
                    ClaudeCodeGuiBundle.message("toolwindow.jcefRemoteActionFailed")
            );
            replaceMainContent(failedPanel);
            return;
        }
        JPanel panel = ErrorPanelBuilder.buildCenteredPanel(
                "✓",
                ClaudeCodeGuiBundle.message("toolwindow.jcefOutOfProcessDisabled"),
                ClaudeCodeGuiBundle.message("toolwindow.jcefOutOfProcessDisabledSolution")
        );
        replaceMainContent(panel);
    }

    /**
     * Show a generic restart-required panel when webview recovery failed
     * for non-JCEF-specific reasons (e.g., panel removal, dispose errors).
     */
    private void showWebviewRecoveryFailedPanel() {
        host.getWebviewWatchdog().stop();
        JPanel panel = ErrorPanelBuilder.buildCenteredPanel(
            "⚠️",
            ClaudeCodeGuiBundle.message("toolwindow.jcefRestartRequired"),
            ClaudeCodeGuiBundle.message("toolwindow.jcefRestartRequiredSolution")
        );
        replaceMainContent(panel);
    }

    private void showLoadingPanel() {
        JPanel panel = ErrorPanelBuilder.buildLoadingPanel(
            "⏳",
            ClaudeCodeGuiBundle.message("toolwindow.extractingTitle"),
            ClaudeCodeGuiBundle.message("toolwindow.extractingDesc")
        );
        replaceMainContent(panel);
        LOG.info("[ClaudeSDKToolWindow] Showing loading panel while bridge extracts...");
    }

    private void invokeLaterForToolWindow(@NotNull Runnable runnable) {
        if (isOwnerDisposed()) {
            return;
        }
        Project project = this.host.getProject();
        Consumer<Runnable> scheduler = project == null
                ? action -> ApplicationManager.getApplication().invokeLater(action)
                : action -> ToolWindowManager.getInstance(project).invokeLater(action);
        scheduleWhileAlive(this::isOwnerDisposed, scheduler, runnable);
    }

    private boolean isOwnerDisposed() {
        Project project = host.getProject();
        return host.isDisposed() || (project != null && project.isDisposed());
    }

    /** Check both before enqueueing and at delivery; never fall back for a disposed project. */
    static void scheduleWhileAlive(BooleanSupplier disposed, Consumer<Runnable> scheduler, Runnable action) {
        if (disposed.getAsBoolean()) {
            return;
        }
        try {
            scheduler.accept(() -> {
                if (!disposed.getAsBoolean()) {
                    action.run();
                }
            });
        } catch (RuntimeException | LinkageError error) {
            if (!disposed.getAsBoolean()) {
                throw error;
            }
        }
    }

    /**
     * Reinitialize UI after bridge extraction completes.
     */
    private void reinitializeAfterExtraction(int expectedInitializationId) {
        invokeLaterForToolWindow(() -> {
            if (host.isDisposed() || !isCurrentInitialization(expectedInitializationId)) {
                releaseInitialization(expectedInitializationId);
                return;
            }
            if (host.getBrowser() != null) {
                releaseInitialization(expectedInitializationId);
                return;
            }
            LOG.info("[ClaudeSDKToolWindow] Bridge extraction complete, reinitializing UI...");
            releaseInitialization(expectedInitializationId);
            createUIComponents();
        });
    }

    /**
     * Retry the environment check without occupying the EDT while the bridge directory settles.
     */
    private void retryCheckEnvironmentWithBackoff(int attempt, int expectedInitializationId) {
        final int maxRetries = 3;
        final int[] backoffDelaysMs = {100, 200, 400};

        if (!isCurrentInitialization(expectedInitializationId) || host.isDisposed()) {
            return;
        }
        if (attempt >= maxRetries) {
            LOG.warn("[ClaudeSDKToolWindow] All " + maxRetries
                    + " retry attempts failed after extraction completion");
            invokeLaterForToolWindow(() -> {
                if (!isCurrentInitialization(expectedInitializationId) || host.isDisposed()) {
                    return;
                }
                releaseInitialization(expectedInitializationId);
                showErrorPanel();
            });
            return;
        }

        int delayMs = backoffDelaysMs[attempt];
        LOG.info("[ClaudeSDKToolWindow] Retry attempt " + (attempt + 1) + "/" + maxRetries
                + ", waiting " + delayMs + "ms...");
        CompletableFuture.delayedExecutor(delayMs, java.util.concurrent.TimeUnit.MILLISECONDS)
                .execute(() -> {
                    if (!isCurrentInitialization(expectedInitializationId) || host.isDisposed()) {
                        return;
                    }
                    boolean environmentReady;
                    try {
                        environmentReady = host.getClaudeSDKBridge().checkEnvironment();
                    } catch (Exception e) {
                        LOG.warn("Environment retry failed: " + e.getMessage(), e);
                        environmentReady = false;
                    }
                    if (environmentReady) {
                        LOG.info("[ClaudeSDKToolWindow] Retry attempt " + (attempt + 1)
                                + " succeeded after extraction completion");
                        reinitializeAfterExtraction(expectedInitializationId);
                    } else {
                        retryCheckEnvironmentWithBackoff(attempt + 1, expectedInitializationId);
                    }
                });
    }

    /**
     * Handle Node.js path save from the error panel input.
     * Verification and auto-detection spawn subprocesses that can block for seconds
     * (or hang in VM/container environments), so they run on a pooled thread; all
     * UI updates are dispatched back to the EDT.
     */
    public void handleNodePathSave(String manualPath) {
        ClaudeSDKBridge claudeSDKBridge = this.host.getClaudeSDKBridge();
        CodexSDKBridge codexSDKBridge = this.host.getCodexSDKBridge();
        Map<String, MarkerCliBridge> cliBridges = this.host.getCliBridges();
        JPanel mainPanel = this.host.getMainPanel();

        final boolean clearRequested = manualPath == null || manualPath.isEmpty();
        if (clearRequested) {
            // Clear the saved path up front so no bridge can use the stale path
            // while detection runs, and show a loading panel in the meantime.
            PropertiesComponent props = PropertiesComponent.getInstance();
            props.unsetValue(NODE_PATH_PROPERTY_KEY);
            claudeSDKBridge.setNodeExecutable(null);
            codexSDKBridge.setNodeExecutable(null);
            applyNodePathToCliBridges(cliBridges, null);
            LOG.info("Cleared manual Node.js path, scheduling auto-detection on background thread");
            showLoadingPanel();
        }

        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            try {
                PropertiesComponent props = PropertiesComponent.getInstance();

                if (clearRequested) {
                    NodeDetectionResult detected = claudeSDKBridge.detectNodeWithDetails();
                    if (detected != null && detected.isFound() && detected.getNodePath() != null) {
                        String detectedPath = detected.getNodePath();
                        props.setValue(NODE_PATH_PROPERTY_KEY, detectedPath);
                        claudeSDKBridge.verifyAndCacheNodePath(detectedPath);
                        codexSDKBridge.setNodeExecutable(detectedPath);
                        applyNodePathToCliBridges(cliBridges, detectedPath);
                        LOG.info("Auto-detected and saved Node.js path: " + detectedPath);
                    }
                    reinitializeUi();
                    return;
                }

                // Verify before saving to avoid caching invalid path
                NodeDetectionResult result = claudeSDKBridge.verifyAndCacheNodePath(manualPath);
                if (result != null && result.isFound()) {
                    // Only save if verification succeeds
                    props.setValue(NODE_PATH_PROPERTY_KEY, manualPath);
                    claudeSDKBridge.setNodeExecutable(manualPath);
                    codexSDKBridge.setNodeExecutable(manualPath);
                    applyNodePathToCliBridges(cliBridges, manualPath);
                    LOG.info("Saved manual Node.js path: " + manualPath);
                    reinitializeUi();
                } else {
                    // Verification failed, show error and don't save invalid path.
                    // Don't reinitialize UI, let user try again.
                    String errorMsg = result != null ? result.getErrorMessage() : "Unknown error";
                    LOG.warn("Node.js path verification failed: " + manualPath + " - " + errorMsg);
                    invokeLaterForToolWindow(() -> JOptionPane.showMessageDialog(mainPanel,
                            "Node.js path verification failed: " + errorMsg + "\n\nPath not saved.",
                            "Invalid Node.js Path", JOptionPane.WARNING_MESSAGE));
                }
            } catch (Exception ex) {
                invokeLaterForToolWindow(() -> JOptionPane.showMessageDialog(mainPanel,
                    "Error saving or applying Node.js path: " + ex.getMessage(),
                    "Error", JOptionPane.ERROR_MESSAGE));
            }
        });
    }

    /**
     * Rebuild the tool window UI on the EDT after the Node.js path changed.
     */
    private void reinitializeUi() {
        recreateWebview("node_path_changed", true);
    }

    /**
     * Reload the webview HTML content.
     */
    public void reloadWebview(String reason) {
        runOnEventDispatchThread(() -> {
            if (isOwnerDisposed()) { return; }
            if (browserCleanup.hasPendingCleanup()) {
                showWebviewRecoveryFailedPanel();
                return;
            }
            JBCefBrowser browser = host.getBrowser();
            try {
                if (browser == null) {
                    recreateWebview(reason + "_no_browser");
                    return;
                }
                if (!this.host.isFrontendReady() && showMissingJawtStartupFailure(browser)) {
                    return;
                }
                LOG.info("[WebviewWatchdog] Reloading webview (" + reason + "), browserId="
                        + System.identityHashCode(browser) + ", " + host.getWebviewWatchdog().describeHealth()
                        + ", " + HtmlLoader.describeHost());
                BrowserBridges currentBridges;
                int pageGeneration;
                synchronized (this.bridgeLock) {
                    currentBridges = this.bridges;
                    pageGeneration = currentBridges == null || !currentBridges.belongsTo(browser)
                            ? -1
                            : beginPageLoad(currentBridges, recoveryPageLoadKind());
                }
                if (pageGeneration < 0) {
                    recreateWebview(reason + "_stale_bridges");
                    return;
                }
                host.activatePageGeneration(pageGeneration);
                host.setFrontendReady(false);
                reloadCurrentPage(browser.getCefBrowser());
                this.scheduleReloadStartCheck(currentBridges, pageGeneration, reason);
                scheduleBridgeInjectionRetries(browser, currentBridges, pageGeneration);
                host.getWebviewWatchdog().resetTimestamps();
                host.getMainPanel().revalidate();
                host.getMainPanel().repaint();
            } catch (Exception | LinkageError e) {
                LOG.warn("[WebviewWatchdog] Reload failed, escalating to recreate: " + e.getMessage(), e);
                recreateWebview(reason + "_reload_failed");
            }
        });
    }

    private void scheduleReloadStartCheck(BrowserBridges currentBridges, int pageGeneration, String reason) {
        synchronized (this.bridgeLock) {
            // Register while teardown still owns this bridge's cancellation.
            if (!this.isCurrentBrowser(currentBridges) || this.host.isFrontendReady()) {
                return;
            }
            currentBridges.reloadStartCheck.schedule(
                    () -> this.isCurrentBrowser(currentBridges)
                            && currentBridges.isCurrentPage(currentBridges.browser, pageGeneration)
                            && !this.host.isFrontendReady()
                            && this.host.getMainPanel().isShowing()
                            && currentBridges.startupProgress.tryClaimReloadRecreation(
                                    pageGeneration, this.host.getWebviewWatchdog()::tryStartReloadRecreation),
                    () -> {
                        LOG.warn("[WebviewWatchdog] Reload did not start within 5000 ms, "
                                + this.host.getWebviewWatchdog().describeHealth() + ", " + currentBridges.startupProgress.describe());
                        this.recreateWebview(reason + "_stalled_reload");
                    });
        }
    }

    /**
     * Reloads the URL already registered for the JCEF browser instead of registering another
     * full HTML payload in the platform-wide {@code loadHTML} request map.
     */
    static void reloadCurrentPage(CefBrowser cefBrowser) {
        cefBrowser.reload();
    }

    private String loadChatHtmlWithInitialTabState() {
        HtmlLoader htmlLoader = host.getHtmlLoader();
        String htmlContent = htmlLoader.loadChatHtml();

        // Each tab reads the same localStorage snapshot. Preserve the session's
        // provider and model on both initial load and watchdog recovery.
        ClaudeSession session = host.getHandlerContext() != null
                ? host.getHandlerContext().getSession() : null;
        String tabProvider = session != null ? session.getProvider() : null;
        String tabModel = session != null ? session.getModel() : null;
        return htmlLoader.injectInitialPageState(
                htmlContent,
                tabProvider,
                tabModel,
                SessionState.discoverUserDshPresetIds(),
                session != null ? session.getReasoningEffort() : null,
                session != null ? session.isClaudeUltracode() : null,
                session != null ? session.getGeminiSandbox() : null,
                host.getDraftCacheKey(), recoveryDraftToken);
    }

    /**
     * Recreate the webview from scratch (dispose old, create new).
     */
    public void recreateWebview(String reason) {
        recreateWebview(reason, false);
    }

    private void recreateWebview(String reason, boolean replacePreparation) {
        runOnEventDispatchThread(() -> {
            if (isOwnerDisposed()) { return; }
            if (replacePreparation) {
                // An explicit configuration retry may recover from a transient native cleanup failure.
                browserCleanup.retry();
                if (isOwnerDisposed()) { return; }
            }
            if (browserCleanup.hasPendingCleanup()) {
                showWebviewRecoveryFailedPanel();
                return;
            }
            JBCefBrowser browser = host.getBrowser();
            if (!replacePreparation && initialization.isInProgress()) {
                LOG.debug("[WebviewWatchdog] Reuse pending webview preparation (" + reason + ")");
                return;
            }

            // Invalidate a preparation worker even when the old browser is already absent.
            // Otherwise a stale worker can publish its HTML after this recreate request.
            this.initialization.invalidate();

            synchronized (this.bridgeLock) {
                this.nextBrowserPageLoadKind = recoveryPageLoadKind();
            }
            int invalidationGeneration = invalidateCurrentPage();
            host.activatePageGeneration(invalidationGeneration);
            host.setFrontendReady(false);
            JPanel mainPanel = host.getMainPanel();
            try {
                if (browser != null) {
                    // Detach the host, then release queries before their owning browser.
                    disposeFailedBrowser(browser);
                    if (browserCleanup.hasPendingCleanup()) {
                        showWebviewRecoveryFailedPanel();
                        return;
                    }
                }

                LOG.info("[WebviewWatchdog] Recreating webview (" + reason + ")");
                if (isOwnerDisposed()) { return; }
                mainPanel.removeAll();
                createUIComponents();
                mainPanel.revalidate();
                mainPanel.repaint();
            } catch (Exception | LinkageError e) {
                LOG.warn("[WebviewWatchdog] Recreate failed: " + e.getMessage(), e);
                // An exception reaching here escaped createUIComponents' internal
                // handler (which already routes JCEF remote NPEs to the restart
                // panel). mainPanel was already cleared above, so without a
                // terminal panel the tab would be left permanently blank.
                // Use a generic restart panel instead of JCEF-remote-specific,
                // since the error could be from remove/dispose/revalidate rather
                // than JCEF itself.
                showWebviewRecoveryFailedPanel();
            }
        });
    }

    private void runOnEventDispatchThread(Runnable action) {
        if (SwingUtilities.isEventDispatchThread()) {
            action.run();
        } else {
            ApplicationManager.getApplication().invokeLater(action);
        }
    }

    /**
     * Release the JBCefJSQuery bridges.
     * Must be called before the owning browser is disposed so the native
     * callback handles do not outlive the browser.
     */
    public void disposeBridges() {
        // A preparation worker may still be reading the bundled page when the browser is
        // replaced or the window is disposed. Invalidate its EDT continuation so it cannot
        // attach stale HTML to a later browser lifecycle.
        this.initialization.invalidate();

        BrowserBridges currentBridges;
        synchronized (this.bridgeLock) {
            currentBridges = this.bridges;
            this.bridges = null;
        }
        // Dispose outside the lock so the JCEF native teardown each query
        // triggers does not stall other bridgeLock waiters (onLoadEnd, the
        // generation checks in sibling handlers). Bridges == null above
        // guarantees no new dispatch will race with the native query disposal
        // that follows, and message handlers no longer hold bridgeLock while
        // dispatching into the host.
        if (currentBridges != null) {
            currentBridges.dispose();
        }
    }

    /** Owns preparation admission and invalidation as one atomic state transition. */
    static final class InitializationState {
        private int generation;
        private boolean inProgress;

        synchronized int begin() {
            if (inProgress) {
                return 0;
            }
            inProgress = true;
            return ++generation;
        }

        synchronized boolean isCurrent(int expectedGeneration) {
            return inProgress && generation == expectedGeneration;
        }

        synchronized boolean isInProgress() {
            return inProgress;
        }

        synchronized void finish(int expectedGeneration) {
            if (generation == expectedGeneration) {
                inProgress = false;
            }
        }

        synchronized void invalidate() {
            generation++;
            inProgress = false;
        }
    }

    private static final class BrowserBridges {
        private final JBCefBrowser browser;
        private final JBCefJSQuery jsQuery;
        private final JBCefJSQuery clipboardPathQuery;
        private final JBCefJSQuery hidePanelQuery;
        private int pageGeneration;
        private PageLoadKind pageLoadKind = PageLoadKind.INITIAL_LOAD;
        private final WebviewStartupProgress startupProgress = new WebviewStartupProgress();
        // The notice belongs to this browser's Swing lifetime, including in-place reloads.
        private JPanel startupFailureNotice;
        private final PageConfigurationCache configurationCache = new PageConfigurationCache();
        private final BridgeInjectionTimerLifecycle bridgeRetryLifecycle =
                new BridgeInjectionTimerLifecycle();
        private final ReloadStartCheck reloadStartCheck = new ReloadStartCheck();

        private BrowserBridges(JBCefBrowser browser) {
            this.browser = browser;
            JBCefJSQuery createdJsQuery = null;
            JBCefJSQuery createdClipboardPathQuery = null;
            JBCefJSQuery createdHidePanelQuery = null;
            try {
                JBCefBrowserBase browserBase = browser;
                createdJsQuery = JBCefJSQuery.create(browserBase);
                createdClipboardPathQuery = JBCefJSQuery.create(browserBase);
                createdHidePanelQuery = JBCefJSQuery.create(browserBase);
            } catch (RuntimeException | LinkageError e) {
                disposeQueryQuietly(createdHidePanelQuery);
                disposeQueryQuietly(createdClipboardPathQuery);
                disposeQueryQuietly(createdJsQuery);
                throw e;
            }
            this.jsQuery = createdJsQuery;
            this.clipboardPathQuery = createdClipboardPathQuery;
            this.hidePanelQuery = createdHidePanelQuery;
        }

        private synchronized void beginPageLoad(int newPageGeneration, PageLoadKind newPageLoadKind) {
            this.reloadStartCheck.cancel();
            this.pageGeneration = newPageGeneration;
            this.pageLoadKind = newPageLoadKind;
            this.startupProgress.beginPageLoad(newPageGeneration);
            this.configurationCache.reset(newPageGeneration);
            this.bridgeRetryLifecycle.beginPageLoad(newPageGeneration);
        }

        private synchronized int getPageGeneration() {
            return pageGeneration;
        }

        private synchronized PageLoadKind getPageLoadKind() {
            return pageLoadKind;
        }

        private boolean belongsTo(JBCefBrowser browser) {
            return this.browser == browser;
        }

        private boolean isCurrentFor(JBCefBrowser browser) {
            // Remote JCEF proxies used by Android Studio can report isClosed()
            // while their rendered page and JSQuery channel are still active.
            // The owning WebviewInitializer already clears its bridge generation
            // before browser disposal/recreation, so identity is the reliable
            // lifecycle guard for callbacks and fallback injection.
            return this.belongsTo(browser);
        }

        private synchronized boolean isCurrentPage(JBCefBrowser browser, int expectedPageGeneration) {
            return this.belongsTo(browser) && pageGeneration == expectedPageGeneration;
        }

        private boolean startBridgeInjectionRetriesIfAbsent(
                int expectedPageGeneration,
                BooleanSupplier retryAllowed,
                IntPredicate retryAction
        ) {
            return this.bridgeRetryLifecycle.startIfAbsent(
                    expectedPageGeneration, retryAllowed, retryAction);
        }

        private void stopBridgeInjectionTimer() {
            this.bridgeRetryLifecycle.stop();
        }

        private synchronized void cancelReloadStartCheck(int expectedPageGeneration) {
            if (this.pageGeneration == expectedPageGeneration) {
                this.reloadStartCheck.cancel();
            }
        }

        private String getOrCreateConfigurationScript(
                int expectedPageGeneration,
                Supplier<String> scriptBuilder
        ) {
            return this.configurationCache.getOrCreate(expectedPageGeneration, scriptBuilder);
        }

        private void dispose() {
            this.reloadStartCheck.cancel();
            stopBridgeInjectionTimer();
            disposeQueryQuietly(this.hidePanelQuery);
            disposeQueryQuietly(this.clipboardPathQuery);
            disposeQueryQuietly(this.jsQuery);
        }
    }

    /** Lets a reload that never starts skip the remaining generic startup wait. */
    static final class ReloadStartCheck {
        private static final int RELOAD_START_TIMEOUT_MS = 5_000;
        private Timer timer;

        synchronized void schedule(BooleanSupplier claimRecreation, Runnable recreate) {
            this.cancel();
            Timer candidate = new Timer(RELOAD_START_TIMEOUT_MS, null);
            candidate.setRepeats(false);
            candidate.addActionListener(event -> {
                if (this.take(candidate) && claimRecreation.getAsBoolean()) {
                    recreate.run();
                }
            });
            this.timer = candidate;
            candidate.start();
        }

        private synchronized boolean take(Timer expectedTimer) {
            if (this.timer != expectedTimer) {
                return false;
            }
            this.cancel();
            return true;
        }

        synchronized void cancel() {
            if (this.timer != null) {
                this.timer.stop();
                this.timer = null;
            }
        }

        synchronized Timer getTimer() {
            return this.timer;
        }
    }

    /** Owns the single Swing retry timer associated with the current runtime page generation. */
    static final class BridgeInjectionTimerLifecycle {
        private int pageGeneration;
        private Timer timer;

        synchronized void beginPageLoad(int newPageGeneration) {
            stop();
            this.pageGeneration = newPageGeneration;
        }

        boolean startIfAbsent(
                int expectedPageGeneration,
                BooleanSupplier retryAllowed,
                IntPredicate retryAction
        ) {
            if (!retryAllowed.getAsBoolean()) {
                stopIfCurrentGeneration(expectedPageGeneration);
                return false;
            }

            AtomicInteger attempts = new AtomicInteger();
            Timer candidate = new Timer(BRIDGE_INJECTION_FAST_RETRY_INTERVAL_MS, null);
            candidate.addActionListener(event -> {
                int attempt = attempts.incrementAndGet();
                if (!retryAllowed.getAsBoolean()) {
                    stop(candidate);
                    return;
                }
                candidate.setDelay(bridgeInjectionRetryDelayMs(attempt + 1));
                if (!retryAction.test(attempt)) {
                    stop(candidate);
                }
            });
            candidate.setInitialDelay(BRIDGE_INJECTION_FAST_RETRY_INTERVAL_MS);

            synchronized (this) {
                if (this.pageGeneration != expectedPageGeneration || this.timer != null) {
                    return false;
                }
                this.timer = candidate;
            }
            candidate.start();
            return true;
        }

        synchronized void stop() {
            if (this.timer != null) {
                this.timer.stop();
                this.timer = null;
            }
        }

        private synchronized void stopIfCurrentGeneration(int expectedPageGeneration) {
            if (this.pageGeneration == expectedPageGeneration) {
                stop();
            }
        }

        private synchronized void stop(Timer expectedTimer) {
            expectedTimer.stop();
            if (this.timer == expectedTimer) {
                this.timer = null;
            }
        }

        synchronized Timer getTimer() {
            return this.timer;
        }
    }

    static final class PageConfigurationCache {
        private int pageGeneration;
        private String configurationScript;

        synchronized void reset(int newPageGeneration) {
            this.pageGeneration = newPageGeneration;
            this.configurationScript = null;
        }

        synchronized String getOrCreate(int expectedPageGeneration, Supplier<String> scriptBuilder) {
            if (this.pageGeneration != expectedPageGeneration) {
                return null;
            }
            if (this.configurationScript == null) {
                this.configurationScript = scriptBuilder.get();
            }
            return this.configurationScript;
        }
    }

    private static void disposeQueryQuietly(JBCefJSQuery query) {
        if (query == null) {
            return;
        }
        try {
            query.dispose();
        } catch (Exception | LinkageError e) {
            LOG.warn("Failed to dispose JBCefJSQuery: " + e.getMessage(), e);
        }
    }
}
