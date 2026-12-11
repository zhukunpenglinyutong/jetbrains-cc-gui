package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.intellij.diff.DiffContentFactory;
import com.intellij.diff.DiffManager;
import com.intellij.diff.DiffRequestPanel;
import com.intellij.diff.requests.SimpleDiffRequest;
import com.intellij.diff.util.DiffUserDataKeys;
import com.intellij.openapi.fileTypes.FileType;
import com.intellij.openapi.fileTypes.FileTypeManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.ui.DialogWrapper;
import org.jetbrains.annotations.Nullable;

import javax.swing.JComponent;
import java.awt.Dimension;
import java.util.function.Consumer;

/** Native IDE dialog; the two documents are previews, never the target file. */
final class ReviewDialog extends DialogWrapper implements ReviewQueue.Window {
    private final Project project;
    private final FilePreview preview;
    private final Consumer<Boolean> answer;
    private boolean answered;

    ReviewDialog(Project project, FilePreview preview, int position, int total, Consumer<Boolean> answer) {
        super(project, false);
        this.project = project;
        this.preview = preview;
        this.answer = answer;
        String fileName = preview.path().getFileName() == null
                ? preview.path().toString()
                : preview.path().getFileName().toString();
        if (total > 1) {
            setTitle(ClaudeCodeGuiBundle.message(
                    "codex.nativeDiff.titleWithProgress", position, total, fileName));
        } else {
            setTitle(ClaudeCodeGuiBundle.message("codex.nativeDiff.title", fileName));
        }
        setOKButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.accept"));
        setCancelButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.reject"));
        setModal(false);
        init();
    }

    @Override
    protected @Nullable JComponent createCenterPanel() {
        DiffRequestPanel panel = DiffManager.getInstance().createRequestPanel(project, getDisposable(), null);
        DiffContentFactory factory = DiffContentFactory.getInstance();
        String fileName = preview.path().getFileName() == null
                ? preview.path().toString()
                : preview.path().getFileName().toString();
        FileType type = FileTypeManager.getInstance().getFileTypeByFileName(fileName);
        SimpleDiffRequest request = new SimpleDiffRequest(
                preview.path().toString(),
                factory.create(project, preview.before(), type),
                factory.create(project, preview.after(), type),
                ClaudeCodeGuiBundle.message("codex.nativeDiff.before"),
                ClaudeCodeGuiBundle.message("codex.nativeDiff.after"));
        request.putUserData(DiffUserDataKeys.FORCE_READ_ONLY, true);
        panel.setRequest(request);
        panel.getComponent().setPreferredSize(new Dimension(1050, 650));
        return panel.getComponent();
    }

    @Override
    protected void doOKAction() {
        super.doOKAction();
        complete(true);
    }

    @Override
    public void doCancelAction() {
        super.doCancelAction();
        complete(false);
    }

    private void complete(boolean accepted) {
        if (!answered) {
            answered = true;
            answer.accept(accepted);
        }
    }

    @Override
    public void close() {
        if (!isDisposed()) {
            doCancelAction();
        }
    }
}
