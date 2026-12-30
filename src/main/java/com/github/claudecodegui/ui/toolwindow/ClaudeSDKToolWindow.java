package com.github.claudecodegui.ui.toolwindow;

import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.settings.TabStateService;
import com.github.claudecodegui.startup.BridgePreloader;
import com.github.claudecodegui.ui.ErrorPanelBuilder;
import com.github.claudecodegui.ui.detached.DetachedWindowManager;
import com.github.claudecodegui.ui.editor.SelectionFloatingToolbarController;
import com.github.claudecodegui.util.JcefClassAvailability;
import com.github.claudecodegui.util.JcefMissingGuidance;
import com.github.claudecodegui.util.PlatformUtils;
import com.intellij.openapi.actionSystem.ActionUpdateThread;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.DumbAware;
import com.intellij.openapi.project.DumbAwareAction;
import com.intellij.openapi.project.DumbAwareToggleAction;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.SystemInfo;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.openapi.wm.ToolWindowFactory;
import com.intellij.openapi.wm.ToolWindowManager;
import com.intellij.ui.JBColor;
import com.intellij.ui.content.Content;
import com.intellij.ui.content.ContentFactory;
import com.intellij.ui.content.ContentManager;
import com.intellij.ui.content.ContentManagerEvent;
import com.intellij.ui.content.ContentManagerListener;
import org.jetbrains.annotations.NotNull;

import javax.swing.*;
import java.awt.*;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.Consumer;
import java.util.function.Predicate;

/**
 * Claude SDK chat tool window.
 * Implements DumbAware to allow usage during index building.
 */
public class ClaudeSDKToolWindow implements ToolWindowFactory, DumbAware {

    private static final Logger LOG = Logger.getInstance(ClaudeSDKToolWindow.class);
    public static final String TOOL_WINDOW_ID = "CCG";
    public static final String TOOL_WINDOW_DISPLAY_NAME = "CC GUI";
    private static final Map<Project, ClaudeChatWindow> instances = new ConcurrentHashMap<>();
    private static final Map<Content, ClaudeChatWindow> contentToWindowMap = new ConcurrentHashMap<>();
    private static volatile boolean shutdownHookRegistered = false;
    private static final String TAB_NAME_PREFIX = "AI";
    /** Matches tab names like "AI1", "AI1..." (answering) or "AI1 (completed)" — extracts the numeric part. */
    private static final java.util.regex.Pattern TAB_NAME_PATTERN =
            java.util.regex.Pattern.compile("^" + TAB_NAME_PREFIX + "(\\d+)");
    private static final Set<Content> detachingContents =
            Collections.newSetFromMap(new ConcurrentHashMap<>());

    public static ClaudeChatWindow getChatWindow(Project project) {
        return instances.get(project);
    }

    public static List<ClaudeChatWindow> getChatWindows(Project project) {
        ToolWindow toolWindow = ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW_ID);
        if (toolWindow == null) {
            return Collections.emptyList();
        }
        List<ClaudeChatWindow> result = new java.util.ArrayList<>();
        for (Content content : toolWindow.getContentManager().getContents()) {
            ClaudeChatWindow window = contentToWindowMap.get(content);
            if (window != null && !window.isDisposed()) {
                result.add(window);
            }
        }
        return result;
    }

    public static ClaudeChatWindow getSelectedChatWindow(Project project) {
        ToolWindow toolWindow = ToolWindowManager.getInstance(project).getToolWindow(TOOL_WINDOW_ID);
        if (toolWindow == null) {
            return null;
        }
        return contentToWindowMap.get(toolWindow.getContentManager().getSelectedContent());
    }

    public static String getNextTabName(ToolWindow toolWindow) {
        if (toolWindow == null) {
            return TAB_NAME_PREFIX + "1";
        }

        ContentManager contentManager = toolWindow.getContentManager();
        int maxNumber = 0;

        for (Content content : contentManager.getContents()) {
            String displayName = content.getDisplayName();
            if (displayName == null) {
                continue;
            }
            // Extract the leading number after the "AI" prefix so status suffixes
            // like "AI1..." (answering) or "AI1 (completed)" still count.
            java.util.regex.Matcher matcher = TAB_NAME_PATTERN.matcher(displayName);
            if (matcher.find()) {
                try {
                    int number = Integer.parseInt(matcher.group(1));
                    if (number > maxNumber) {
                        maxNumber = number;
                    }
                } catch (NumberFormatException ignored) {
                }
            }
        }

        return TAB_NAME_PREFIX + (maxNumber + 1);
    }

    static void registerWindow(Project project, ClaudeChatWindow window) {
        synchronized (instances) {
            ClaudeChatWindow oldInstance = instances.get(project);
            if (oldInstance != null && oldInstance != window) {
                LOG.warn("Window instance already exists for project " + project.getName() + ", replacing old instance");
                oldInstance.dispose();
            }
            instances.put(project, window);
        }
    }

    static void unregisterWindow(Project project, ClaudeChatWindow window) {
        synchronized (instances) {
            if (instances.get(project) == window) {
                instances.remove(project);
            }
        }
    }

    static void registerContentMapping(Content content, ClaudeChatWindow window) {
        contentToWindowMap.put(content, window);
    }

    static void unregisterContentMapping(Content content) {
        contentToWindowMap.remove(content);
    }

    private static Set<ClaudeChatWindow> collectProjectChatWindows(@NotNull Project project) {
        Set<ClaudeChatWindow> windows = Collections.newSetFromMap(new java.util.IdentityHashMap<>());
        ClaudeChatWindow mainWindow = instances.get(project);
        if (mainWindow != null) {
            windows.add(mainWindow);
        }
        for (ClaudeChatWindow window : contentToWindowMap.values()) {
            if (window != null && project.equals(window.getProject())) {
                windows.add(window);
            }
        }
        windows.addAll(DetachedWindowManager.getAllDetachedChatWindows(project));
        return windows;
    }

    /**
     * Public version of {@link #collectProjectChatWindows(Project)} for NodeProcessRegistry.
     * Returns all chat windows belonging to the given project, including tab windows
     * and detached floating windows.
     */
    public static Set<ClaudeChatWindow> getAllChatWindowsForProject(@NotNull Project project) {
        return collectProjectChatWindows(project);
    }

    private static Set<ClaudeChatWindow> collectAllChatWindows() {
        Set<ClaudeChatWindow> windows = Collections.newSetFromMap(new java.util.IdentityHashMap<>());
        windows.addAll(instances.values());
        windows.addAll(contentToWindowMap.values());
        windows.addAll(DetachedWindowManager.getAllDetachedChatWindows());
        return windows;
    }

    private static String resolveRestoredTabName(@NotNull TabStateService tabStateService, int index) {
        String savedName = tabStateService.getTabName(index);
        if (savedName != null && !savedName.isEmpty()) {
            LOG.info("[TabManager] Restored tab " + index + " name from storage: " + savedName);
            return savedName;
        }
        return TAB_NAME_PREFIX + (index + 1);
    }

    private static void cleanupWindowProcesses(@NotNull ClaudeChatWindow window) {
        try {
            if (window.getClaudeSDKBridge() != null) {
                window.getClaudeSDKBridge().cleanupAllProcesses();
            }
            if (window.getCodexSDKBridge() != null) {
                window.getCodexSDKBridge().cleanupAllProcesses();
            }
            if (window.getCliBridges() != null) {
                for (com.github.claudecodegui.provider.common.MarkerCliBridge bridge
                        : window.getCliBridges().values()) {
                    if (bridge != null) {
                        bridge.cleanupAllProcesses();
                    }
                }
            }
        } catch (Exception e) {
            LOG.error("[ShutdownHook] Error cleaning up processes: " + e.getMessage(), e);
        }
    }

    private static void disposeProjectChatWindows(@NotNull Project project) {
        Set<ClaudeChatWindow> windows = collectProjectChatWindows(project);
        if (windows.isEmpty()) {
            return;
        }
        LOG.info("[ToolWindow] Disposing " + windows.size() + " chat window(s) for project: " + project.getName());
        for (ClaudeChatWindow window : new HashSet<>(windows)) {
            if (window != null && !window.isDisposed()) {
                try {
                    window.dispose();
                } catch (Exception e) {
                    LOG.error("[ToolWindow] Failed to dispose chat window for project: " + project.getName(), e);
                }
            }
        }
    }

    /**
     * Mark a Content as being detached (moving to a floating window).
     * This prevents the contentRemoved listener from disposing the associated ClaudeChatWindow.
     */
    public static void markContentAsDetaching(Content content) {
        detachingContents.add(content);
    }

    public static void unmarkContentAsDetaching(Content content) {
        detachingContents.remove(content);
    }

    static boolean isContentDetaching(Content content) {
        return detachingContents.contains(content);
    }

    public static ClaudeChatWindow getChatWindowForContent(Content content) {
        return content != null ? contentToWindowMap.get(content) : null;
    }

    @Override
    public void init(@NotNull ToolWindow toolWindow) {
        toolWindow.setTitle(TOOL_WINDOW_DISPLAY_NAME);
        toolWindow.setStripeTitle(TOOL_WINDOW_DISPLAY_NAME);
    }

    @Override
    public void createToolWindowContent(@NotNull Project project, @NotNull ToolWindow toolWindow) {
        // ClaudeChatWindow construction resolves JBCefOSRHandlerFactory. On Android Studio
        // that class is absent until Web Browser (JCEF) is installed, so show guidance
        // before bridge startup, tab restoration, listeners, or chat-window linkage.
        if (!JcefClassAvailability.isAvailable(ClaudeSDKToolWindow.class.getClassLoader())) {
            LOG.info("[ToolWindow] JCEF classes are unavailable, showing installation guidance");
            installJcefMissingPanel(toolWindow);
            return;
        }

        registerShutdownHook();

        // Lets the review service evict orphaned handoff drafts whose chat target no
        // longer exists, without the storage layer depending on tool-window classes.
        com.github.claudecodegui.markdown.MarkdownReviewService.getInstance(project).setLiveTargetsSupplier(() -> {
            // Runs inside the service monitor during saveBatch eviction; the
            // ToolWindow/ContentManager queries below are only valid on the EDT.
            com.intellij.openapi.application.ApplicationManager.getApplication().assertIsDispatchThread();
            return getChatWindows(project).stream().map(ClaudeChatWindow::getReviewTargetId)
                    .collect(java.util.stream.Collectors.toUnmodifiableSet());
        });

        // Routes withdrawal snapshots (their annotation was completed or deleted) to
        // the chat that owns the automatic draft; the window rejects stale identities.
        com.github.claudecodegui.markdown.MarkdownReviewService.getInstance(project).setBatchPusher(push -> {
            com.intellij.openapi.application.ApplicationManager.getApplication().assertIsDispatchThread();
            for (ClaudeChatWindow window : getChatWindows(project)) {
                if (push.targetId.equals(window.getReviewTargetId())) {
                    try {
                        window.addArtifactReview(push);
                    } catch (RuntimeException error) {
                        // The target moved on (session switch); its webview already
                        // discarded these drafts at the target change.
                        LOG.warn("Markdown review withdrawal skipped: " + error.getMessage());
                    }
                    return;
                }
            }
        });

        ContentFactory contentFactory = ContentFactory.getInstance();
        ContentManager contentManager = toolWindow.getContentManager();

        if (BridgePreloader.isBridgeReady()) {
            LOG.info("[ToolWindow] ai-bridge ready, creating chat window directly");
            createChatWindowContent(project, contentFactory, contentManager);
        } else {
            LOG.info("[ToolWindow] ai-bridge not ready, showing loading panel");
            JPanel loadingPanel = createLoadingPanel();
            Content loadingContent = contentFactory.createContent(loadingPanel, TAB_NAME_PREFIX + "1", false);
            contentManager.addContent(loadingContent);

            ApplicationManager.getApplication().executeOnPooledThread(() -> {
                try {
                    BridgePreloader.getSharedResolver().findSdkDir();
                    CompletableFuture<Boolean> future = BridgePreloader.waitForBridgeAsync();
                    Boolean ready = future.get(60, TimeUnit.SECONDS);

                    if (project.isDisposed()) { return; }

                    ToolWindowManager.getInstance(project).invokeLater(() -> {
                        if (project.isDisposed()) { return; }

                        if (ready != null && ready) {
                            LOG.info("[ToolWindow] ai-bridge ready, replacing loading panel with chat window");
                            replaceLoadingPanelWithChatWindow(project, contentFactory, contentManager, loadingContent);
                        } else {
                            LOG.error("[ToolWindow] ai-bridge preparation failed");
                            updateLoadingPanelWithError(loadingPanel, "AI Bridge preparation failed. Please restart IDE.");
                        }
                    });
                } catch (TimeoutException e) {
                    LOG.error("[ToolWindow] ai-bridge preparation timeout");
                    ToolWindowManager.getInstance(project).invokeLater(() -> {
                        if (!project.isDisposed()) {
                            updateLoadingPanelWithError(loadingPanel, "AI Bridge preparation timeout. Please restart IDE.");
                        }
                    });
                } catch (Exception e) {
                    LOG.error("[ToolWindow] ai-bridge preparation error: " + e.getMessage());
                    ToolWindowManager.getInstance(project).invokeLater(() -> {
                        if (!project.isDisposed()) {
                            updateLoadingPanelWithError(loadingPanel, "Error: " + e.getMessage());
                        }
                    });
                }
            });
        }

        if (PlatformUtils.isPluginDevMode()) {
            com.intellij.openapi.actionSystem.AnAction devToolsAction =
                    com.intellij.openapi.actionSystem.ActionManager.getInstance()
                            .getAction("ClaudeCodeGUI.OpenDevToolsAction");
            if (devToolsAction != null) {
                toolWindow.setTitleActions(java.util.List.of(devToolsAction));
            }
        }

        com.intellij.openapi.actionSystem.AnAction renameTabAction =
                com.intellij.openapi.actionSystem.ActionManager.getInstance()
                        .getAction("ClaudeCodeGUI.RenameTabAction");
        com.intellij.openapi.actionSystem.AnAction detachTabAction =
                com.intellij.openapi.actionSystem.ActionManager.getInstance()
                        .getAction("ClaudeCodeGUI.DetachTabAction");
        com.intellij.openapi.actionSystem.AnAction saveAsTemplateAction =
                com.intellij.openapi.actionSystem.ActionManager.getInstance()
                        .getAction("ClaudeCodeGUI.SaveAsTemplateAction");
        com.intellij.openapi.actionSystem.AnAction createFromTemplateAction =
                com.intellij.openapi.actionSystem.ActionManager.getInstance()
                        .getAction("ClaudeCodeGUI.CreateFromTemplateAction");

        com.intellij.openapi.actionSystem.DefaultActionGroup gearActions =
                new com.intellij.openapi.actionSystem.DefaultActionGroup();
        gearActions.add(new DumbAwareToggleAction(ClaudeCodeGuiBundle.message("floatingToolbar.show.text")) {
            @Override
            public @NotNull ActionUpdateThread getActionUpdateThread() {
                return ActionUpdateThread.EDT;
            }

            @Override
            public boolean isSelected(@NotNull AnActionEvent event) {
                return project.getService(SelectionFloatingToolbarController.class).isEnabled();
            }

            @Override
            public void setSelected(@NotNull AnActionEvent event, boolean state) {
                project.getService(SelectionFloatingToolbarController.class).setEnabled(state);
            }
        });
        if (renameTabAction != null) {
            gearActions.add(renameTabAction);
        }
        if (detachTabAction != null) {
            gearActions.add(detachTabAction);
        }
        // Keep recovery in the IDE menu so it still works when the page cannot handle input.
        gearActions.add(chatRecoveryAction(contentManager, ClaudeCodeGuiBundle.message("action.reloadChatPage.text"),
                ClaudeChatWindow::canReloadChatPage, ClaudeChatWindow::reloadChatPage));
        if (SystemInfo.isWindows) {
            gearActions.add(chatRecoveryAction(contentManager, ClaudeCodeGuiBundle.message("action.recoverChatInCompatibilityMode.text"),
                    ClaudeChatWindow::canRecoverChatInCompatibilityMode, ClaudeChatWindow::recoverChatInCompatibilityMode));
        }
        if (saveAsTemplateAction != null) {
            gearActions.addSeparator();
            gearActions.add(saveAsTemplateAction);
        }
        if (createFromTemplateAction != null) {
            gearActions.add(createFromTemplateAction);
        }
        toolWindow.setAdditionalGearActions(gearActions);

        registerProjectCloseListener(project);

        contentManager.addContentManagerListener(new ContentManagerListener() {
            @Override
            public void contentAdded(@NotNull ContentManagerEvent event) {
                updateTabCloseableState(contentManager);
                TabStateService tabStateService = TabStateService.getInstance(project);
                ClaudeChatWindow window = contentToWindowMap.get(event.getContent());
                // Restored and reattached windows bind before addContent. New windows
                // bind afterwards, once we have made room for their first snapshot.
                tabStateService.onTabAdded(contentManager.getIndexOfContent(event.getContent()),
                        window == null ? null : window.getDraftId());
            }

            @Override
            public void selectionChanged(@NotNull ContentManagerEvent event) {
                if (contentManager.getSelectedContent() != event.getContent()) {
                    return;
                }
                ClaudeChatWindow window = contentToWindowMap.get(event.getContent());
                if (window != null) {
                    TabStateService.getInstance(project).saveSelectedTabIndex(
                            contentManager.getIndexOfContent(event.getContent()));
                    window.onTabActivated();
                    window.loadRestoredHistoryIfNeeded();
                }
            }

            @Override
            public void contentRemoved(@NotNull ContentManagerEvent event) {
                updateTabCloseableState(contentManager);

                Content removedContent = event.getContent();
                ClaudeChatWindow window = contentToWindowMap.get(removedContent);
                if (window == null || window.isDisposed() || project.isDisposed()) {
                    // Project shutdown releases the window before the IDE removes its content.
                    return;
                }
                if (isContentDetaching(removedContent)) {
                    TabStateService.getInstance(project).onTabDetached(event.getIndex());
                    LOG.info("[TabManager] Tab detaching to floating window, skipping dispose: "
                        + removedContent.getDisplayName());
                    return;
                }

                int removedIndex = event.getIndex();
                TabStateService tabStateService = TabStateService.getInstance(project);
                tabStateService.onTabRemoved(removedIndex);
                Content selectedContent = contentManager.getSelectedContent();
                tabStateService.saveSelectedTabIndex(
                        selectedContent == null ? 0 : contentManager.getIndexOfContent(selectedContent));

                LOG.info("[TabManager] Disposing ClaudeChatWindow for removed tab: "
                        + removedContent.getDisplayName());
                com.github.claudecodegui.markdown.MarkdownReviewService.getInstance(project)
                        .dropPending(window.getReviewTargetId());
                window.closeTab();
            }

            @Override
            public void contentRemoveQuery(@NotNull ContentManagerEvent event) {
                Content content = event.getContent();
                if (isContentDetaching(content)) {
                    return;
                }

                String tabName = content.getDisplayName();
                int result = com.intellij.openapi.ui.Messages.showYesNoDialog(
                    project,
                    ClaudeCodeGuiBundle.message("tab.close.confirm.message", tabName),
                    ClaudeCodeGuiBundle.message("tab.close.confirm.title"),
                    ClaudeCodeGuiBundle.message("tab.close.confirm.yes"),
                    ClaudeCodeGuiBundle.message("tab.close.confirm.no"),
                    com.intellij.openapi.ui.Messages.getQuestionIcon()
                );

                if (result != com.intellij.openapi.ui.Messages.YES) {
                    event.consume();
                }
            }
        });

        updateTabCloseableState(contentManager);
    }

    private static DumbAwareAction chatRecoveryAction(ContentManager contentManager, String text,
                                                       Predicate<ClaudeChatWindow> canRecover, Consumer<ClaudeChatWindow> recover) {
        return new DumbAwareAction(text) {
            @Override
            public @NotNull ActionUpdateThread getActionUpdateThread() {
                return ActionUpdateThread.EDT;
            }

            @Override
            public void update(@NotNull AnActionEvent event) {
                ClaudeChatWindow window = getChatWindowForContent(contentManager.getSelectedContent());
                event.getPresentation().setEnabled(window != null && canRecover.test(window));
            }

            @Override
            public void actionPerformed(@NotNull AnActionEvent event) {
                ClaudeChatWindow window = getChatWindowForContent(contentManager.getSelectedContent());
                if (window != null && canRecover.test(window)) {
                    recover.accept(window);
                }
            }
        };
    }

    private void updateTabCloseableState(ContentManager contentManager) {
        int tabCount = contentManager.getContentCount();
        boolean closeable = tabCount > 1;

        Content first = closeable ? contentManager.getContent(0) : null;
        for (Content tab : contentManager.getContents()) {
            // Keep the startup placeholder until it can be replaced with the first chat.
            tab.setCloseable(closeable && (tab != first || contentToWindowMap.containsKey(tab)));
        }

        LOG.debug("[TabManager] Updated tab closeable state: count=" + tabCount + ", closeable=" + closeable);
    }

    /**
     * Swing fallback used when the JCEF classes cannot be loaded, e.g. when the Web Browser
     * (JCEF) plugin is not installed in Android Studio. Does not touch saved tabs, SDK bridges,
     * or chat-only tool-window actions. The guidance text ends with an IDE restart step.
     */
    private void installJcefMissingPanel(@NotNull ToolWindow toolWindow) {
        JPanel panel = ErrorPanelBuilder.buildCenteredPanel(
                "⚠️",
                JcefMissingGuidance.title(),
                JcefMissingGuidance.solution());
        Content content = ContentFactory.getInstance().createContent(panel, TOOL_WINDOW_DISPLAY_NAME, false);
        content.setCloseable(false);
        toolWindow.getContentManager().addContent(content);
    }

    private JPanel createLoadingPanel() {
        JPanel panel = new JPanel(new GridBagLayout());
        panel.setBackground(com.github.claudecodegui.util.ThemeConfigService.getBackgroundColor());

        JPanel centerPanel = new JPanel();
        centerPanel.setLayout(new BoxLayout(centerPanel, BoxLayout.Y_AXIS));
        centerPanel.setOpaque(false);

        JLabel iconLabel = new JLabel("⚙");
        iconLabel.setFont(iconLabel.getFont().deriveFont(48f));
        iconLabel.setAlignmentX(Component.CENTER_ALIGNMENT);
        centerPanel.add(iconLabel);

        centerPanel.add(Box.createVerticalStrut(16));

        JLabel textLabel = new JLabel(ClaudeCodeGuiBundle.message("toolwindow.preparingBridge"));
        textLabel.setFont(textLabel.getFont().deriveFont(14f));
        textLabel.setAlignmentX(Component.CENTER_ALIGNMENT);
        centerPanel.add(textLabel);

        panel.add(centerPanel);
        return panel;
    }

    private void updateLoadingPanelWithError(JPanel loadingPanel, String errorMessage) {
        loadingPanel.removeAll();

        JPanel centerPanel = new JPanel();
        centerPanel.setLayout(new BoxLayout(centerPanel, BoxLayout.Y_AXIS));
        centerPanel.setOpaque(false);

        JLabel iconLabel = new JLabel("⚠");
        iconLabel.setFont(iconLabel.getFont().deriveFont(48f));
        iconLabel.setForeground(JBColor.ORANGE);
        iconLabel.setAlignmentX(Component.CENTER_ALIGNMENT);
        centerPanel.add(iconLabel);

        centerPanel.add(Box.createVerticalStrut(16));

        JLabel textLabel = new JLabel(errorMessage);
        textLabel.setFont(textLabel.getFont().deriveFont(14f));
        textLabel.setAlignmentX(Component.CENTER_ALIGNMENT);
        centerPanel.add(textLabel);

        loadingPanel.add(centerPanel);
        loadingPanel.revalidate();
        loadingPanel.repaint();
    }

    private void replaceLoadingPanelWithChatWindow(
            @NotNull Project project,
            ContentFactory contentFactory,
            ContentManager contentManager,
            Content loadingContent
    ) {
        TabStateService tabStateService = TabStateService.getInstance(project);
        int savedTabCount = tabStateService.getDockedTabCount();
        int selectedIndex = Math.min(tabStateService.getSelectedTabIndex(), savedTabCount - 1);
        LOG.info("[TabManager] Restoring " + savedTabCount + " tabs from storage");

        String firstTabName = resolveRestoredTabName(tabStateService, 0);
        TabStateService.TabSessionState firstSavedState = tabStateService.getTabSessionState(0);
        ClaudeChatWindow firstChatWindow = new ClaudeChatWindow(project, false, false, firstSavedState);

        loadingContent.setComponent(firstChatWindow.getContent());
        loadingContent.setDisplayName(firstTabName);
        firstChatWindow.setParentContent(loadingContent);
        loadingContent.setDisposer(firstChatWindow::dispose);
        restoreTabSessionState(firstSavedState, 0, firstChatWindow, selectedIndex == 0);

        // IDE actions may have already opened chats after the loading placeholder.
        for (int i = contentManager.getContentCount(); i < savedTabCount; i++) {
            String tabName = resolveRestoredTabName(tabStateService, i);
            TabStateService.TabSessionState savedState = tabStateService.getTabSessionState(i);
            ClaudeChatWindow chatWindow = new ClaudeChatWindow(project, true, false, savedState);

            Content content = contentFactory.createContent(chatWindow.getContent(), tabName, false);
            chatWindow.setParentContent(content);
            content.setDisposer(chatWindow::dispose);
            contentManager.addContent(content);
            restoreTabSessionState(savedState, i, chatWindow, false);
        }

        updateTabCloseableState(contentManager);
        resumeRestoredWorkspace(project, contentManager, selectedIndex);
    }

    private void createChatWindowContent(
            @NotNull Project project,
            ContentFactory contentFactory,
            ContentManager contentManager
    ) {
        TabStateService tabStateService = TabStateService.getInstance(project);
        int savedTabCount = tabStateService.getTabCount();
        int selectedIndex = tabStateService.getSelectedTabIndex();
        LOG.info("[TabManager] Restoring " + savedTabCount + " tabs from storage");

        for (int i = 0; i < savedTabCount; i++) {
            boolean isFirstTab = (i == 0);
            String tabName = resolveRestoredTabName(tabStateService, i);
            TabStateService.TabSessionState savedState = tabStateService.getTabSessionState(i);
            ClaudeChatWindow chatWindow = new ClaudeChatWindow(project, !isFirstTab, false, savedState);

            Content content = contentFactory.createContent(chatWindow.getContent(), tabName, false);
            chatWindow.setParentContent(content);
            chatWindow.setOriginalTabName(tabName);
            content.setDisposer(chatWindow::dispose);
            contentManager.addContent(content);
            restoreTabSessionState(savedState, i, chatWindow, i == selectedIndex);
        }

        updateTabCloseableState(contentManager);
        resumeRestoredWorkspace(project, contentManager, selectedIndex);
    }

    /** Restore focus first, then stagger background allocation so saved tabs do not delay typing. */
    private void resumeRestoredWorkspace(Project project, ContentManager manager, int selectedIndex) {
        Content selected = manager.getContents()[selectedIndex];
        manager.setSelectedContent(selected);
        TabStateService.getInstance(project).saveSelectedTabIndex(selectedIndex);
        ClaudeChatWindow selectedWindow = contentToWindowMap.get(selected);
        if (selectedWindow != null) {
            selectedWindow.preloadRestoredTab();
        }
        java.util.ArrayDeque<Content> remaining = new java.util.ArrayDeque<>(List.of(manager.getContents()));
        remaining.remove(selected);
        if (remaining.isEmpty()) {
            return;
        }
        Timer timer = new Timer(500, event -> {
            Timer source = (Timer) event.getSource();
            if (project.isDisposed() || manager.getContentCount() == 0) {
                source.stop();
                return;
            }
            Content current = manager.getSelectedContent();
            ClaudeChatWindow active = current == null ? null : contentToWindowMap.get(current);
            if (active != null && !active.isDisposed() && !active.isReadyForBackgroundPreload()) {
                return;
            }
            while (!remaining.isEmpty()) {
                Content content = remaining.removeFirst();
                ClaudeChatWindow window = contentToWindowMap.get(content);
                if (window != null && !window.isDisposed() && manager.getIndexOfContent(content) >= 0) {
                    window.preloadRestoredTab();
                    break;
                }
            }
            if (remaining.isEmpty()) {
                source.stop();
            }
        });
        timer.start();
    }

    private void restoreTabSessionState(
            TabStateService.TabSessionState savedState,
            int tabIndex,
            ClaudeChatWindow chatWindow,
            boolean loadImmediately
    ) {
        if (savedState == null) {
            // setParentContent can run before addContent, when there is no index to save yet.
            chatWindow.persistTabSessionState();
            return;
        }
        chatWindow.restorePersistedTabSessionState(savedState, loadImmediately);
        LOG.info("[TabManager] Restored tab " + tabIndex + " session binding from storage");
    }

    private static synchronized void registerShutdownHook() {
        if (shutdownHookRegistered) {
            return;
        }
        shutdownHookRegistered = true;

        Runtime.getRuntime().addShutdownHook(new Thread(() -> {
            LOG.info("[ShutdownHook] IDEA is shutting down, cleaning up all Node.js processes...");

            ExecutorService executor = Executors.newSingleThreadExecutor();
            try {
                Future<?> future = executor.submit(() -> {
                    for (ClaudeChatWindow window : collectAllChatWindows()) {
                        if (window != null) {
                            cleanupWindowProcesses(window);
                        }
                    }
                });

                future.get(3, TimeUnit.SECONDS);
                LOG.info("[ShutdownHook] Node.js process cleanup completed");
            } catch (TimeoutException e) {
                LOG.warn("[ShutdownHook] Process cleanup timed out (3s), forcing exit");
            } catch (Exception e) {
                LOG.error("[ShutdownHook] Process cleanup failed: " + e.getMessage());
            } finally {
                executor.shutdownNow();
            }
        }, "Claude-Process-Cleanup-Hook"));

        LOG.info("[ShutdownHook] JVM Shutdown Hook registered");
    }

    private static final CodeSnippetManager codeSnippetManager = new CodeSnippetManager(instances, contentToWindowMap);

    public static void addSelectionFromExternal(Project project, String selectionInfo) {
        codeSnippetManager.addSelectionFromExternal(project, selectionInfo);
    }

    /**
     * Send project-tree file references to the selected chat tab as structured
     * paths, keeping spaces inside a path separate from multi-file routing.
     */
    public static void addFileReferencesFromExternal(Project project, List<String> filePaths) {
        codeSnippetManager.addFileReferencesFromExternal(project, filePaths);
    }

    /**
     * Register project closing listener to dispose all chat windows for the project.
     * This ensures proper cleanup when a project is closed.
     *
     * @param project The project to listen to
     */
    private void registerProjectCloseListener(@NotNull Project project) {
        ToolWindowLifecycleDisposableService lifecycleDisposable = ToolWindowLifecycleDisposableService.getInstance(project);
        if (!lifecycleDisposable.markProjectCloseListenerRegistered()) {
            return;
        }
        project.getMessageBus().connect(lifecycleDisposable).subscribe(
                com.intellij.openapi.project.ProjectManager.TOPIC,
                new com.intellij.openapi.project.ProjectManagerListener() {
                    @Override
                    public void projectClosing(@NotNull Project closingProject) {
                        if (closingProject.equals(project)) {
                            LOG.info("[ToolWindow] Project closing, disposing chat windows for: " + project.getName());
                            disposeProjectChatWindows(project);
                        }
                    }
                }
        );
    }
}
