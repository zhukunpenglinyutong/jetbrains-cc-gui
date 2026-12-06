package com.github.claudecodegui.permission.nativeDiff;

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

    ReviewDialog(Project project, FilePreview preview, Consumer<Boolean> answer) {
        super(project, false);
        this.project = project;
        this.preview = preview;
        this.answer = answer;
        setTitle("Codex 修改审批 — " + preview.path().getFileName());
        setOKButtonText("接受本次修改");
        setCancelButtonText("拒绝修改");
        setModal(false);
        init();
    }

    @Override
    protected @Nullable JComponent createCenterPanel() {
        DiffRequestPanel panel = DiffManager.getInstance().createRequestPanel(project, getDisposable(), null);
        DiffContentFactory factory = DiffContentFactory.getInstance();
        FileType type = FileTypeManager.getInstance().getFileTypeByFileName(preview.path().getFileName().toString());
        SimpleDiffRequest request = new SimpleDiffRequest(preview.path().toString(),
                factory.create(project, preview.before(), type), factory.create(project, preview.after(), type),
                "修改前", "待批准的修改");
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
        if (!isDisposed()) doCancelAction();
    }
}
