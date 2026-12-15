package com.github.claudecodegui.action.tab;

import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.ui.toolwindow.ClaudeSDKToolWindow;
import com.github.claudecodegui.util.JcefClassAvailability;
import com.github.claudecodegui.util.JcefMissingGuidance;
import com.intellij.openapi.actionSystem.ActionUpdateThread;
import com.intellij.openapi.actionSystem.AnAction;
import com.intellij.openapi.actionSystem.AnActionEvent;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.project.DumbAware;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.wm.ToolWindow;
import com.intellij.openapi.wm.ToolWindowManager;
import com.intellij.ui.content.ContentManager;
import org.jetbrains.annotations.NotNull;


/**
 * Action to create a new chat tab in the CC GUI tool window
 */
public class CreateNewTabAction extends AnAction implements DumbAware {

    private static final Logger LOG = Logger.getInstance(CreateNewTabAction.class);

    public CreateNewTabAction() {
        super(
            ClaudeCodeGuiBundle.message("action.createNewTab.text"),
            ClaudeCodeGuiBundle.message("action.createNewTab.description"),
            null
        );
    }

    @Override
    public @NotNull ActionUpdateThread getActionUpdateThread() {
        return ActionUpdateThread.EDT;
    }

    @Override
    public void actionPerformed(@NotNull AnActionEvent e) {
        Project project = e.getProject();
        if (project == null) {
            LOG.error("[CreateNewTabAction] Project is null");
            return;
        }

        ToolWindow toolWindow = ToolWindowManager.getInstance(project)
                .getToolWindow(ClaudeSDKToolWindow.TOOL_WINDOW_ID);
        if (toolWindow == null) {
            LOG.error("[CreateNewTabAction] Tool window not found");
            return;
        }

        // ClaudeChatWindow construction links JCEF classes; without the Web Browser (JCEF)
        // plugin it throws NoClassDefFoundError, so show guidance instead.
        if (!JcefClassAvailability.isAvailable(CreateNewTabAction.class.getClassLoader())) {
            JcefMissingGuidance.showNotification(project);
            return;
        }

        ClaudeSDKToolWindow.createNewTab(project, toolWindow);
    }

    @Override
    public void update(@NotNull AnActionEvent e) {
        Project project = e.getProject();
        ToolWindow window = project == null ? null : ToolWindowManager.getInstance(project)
                .getToolWindow(ClaudeSDKToolWindow.TOOL_WINDOW_ID);
        ContentManager manager = window == null ? null : window.getContentManagerIfCreated();
        // Do not insert a new tab while the bridge loading panel is restoring saved slots.
        e.getPresentation().setEnabled(window != null && (manager == null || manager.getContentCount() == 0
                || ClaudeSDKToolWindow.getChatWindowForContent(manager.getSelectedContent()) != null));
    }
}
