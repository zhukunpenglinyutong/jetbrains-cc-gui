package com.github.claudecodegui.startup;

import com.github.claudecodegui.ui.editor.SelectionFloatingToolbarController;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.startup.ProjectActivity;
import kotlin.Unit;
import kotlin.coroutines.Continuation;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/**
 * Initializes the editor selection floating toolbar when a project opens.
 */
public class SelectionFloatingToolbarInitializer implements ProjectActivity {

    @Nullable
    @Override
    public Object execute(@NotNull Project project, @NotNull Continuation<? super Unit> continuation) {
        ApplicationManager.getApplication().invokeLater(() -> {
            if (!project.isDisposed()) {
                project.getService(SelectionFloatingToolbarController.class).start();
            }
        });
        return Unit.INSTANCE;
    }
}
