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
import com.intellij.ui.components.JBLabel;
import com.intellij.util.ui.UIUtil;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

import javax.swing.Action;
import javax.swing.JComponent;
import javax.swing.JPanel;
import javax.swing.Timer;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.event.ActionEvent;
import java.util.function.Consumer;

/** Native IDE dialog; the two documents are previews, never the target file. */
final class ReviewDialog extends DialogWrapper implements ReviewQueue.Window {
    private static final int COUNTDOWN_REFRESH_MS = 1000;

    private final Project project;
    private final FilePreview preview;
    private final boolean allowAcceptForSession;
    private final long deadlineMillis;
    private final Consumer<ReviewQueue.Decision> answer;
    private boolean answered;
    private JBLabel countdownLabel;
    private Timer countdownTimer;

    ReviewDialog(
            Project project,
            FilePreview preview,
            int position,
            int total,
            boolean allowAcceptForSession,
            long deadlineMillis,
            Consumer<ReviewQueue.Decision> answer
    ) {
        super(project, false);
        this.project = project;
        this.preview = preview;
        this.allowAcceptForSession = allowAcceptForSession;
        this.deadlineMillis = deadlineMillis;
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
        if (deadlineMillis <= 0L) {
            return panel.getComponent();
        }
        JPanel container = new JPanel(new BorderLayout(0, 6));
        container.add(panel.getComponent(), BorderLayout.CENTER);
        countdownLabel = new JBLabel(formatCountdownText(deadlineMillis - System.currentTimeMillis()));
        countdownLabel.setForeground(UIUtil.getContextHelpForeground());
        countdownTimer = new Timer(COUNTDOWN_REFRESH_MS, event -> updateCountdown());
        countdownTimer.setRepeats(true);
        countdownTimer.start();
        container.add(countdownLabel, BorderLayout.SOUTH);
        return container;
    }

    @Override
    protected @NotNull Action[] createActions() {
        if (!allowAcceptForSession) {
            return new Action[]{getOKAction(), getCancelAction()};
        }
        DialogWrapperAction acceptForSessionAction = new DialogWrapperAction(
                ClaudeCodeGuiBundle.message("codex.nativeDiff.acceptForSession")) {
            @Override
            protected void doAction(ActionEvent event) {
                complete(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
                close(NEXT_USER_EXIT_CODE);
            }
        };
        return new Action[]{getOKAction(), acceptForSessionAction, getCancelAction()};
    }

    private void updateCountdown() {
        if (countdownLabel == null) {
            return;
        }
        long remaining = deadlineMillis - System.currentTimeMillis();
        countdownLabel.setText(formatCountdownText(remaining));
        if (remaining <= 0L && countdownTimer != null) {
            countdownTimer.stop();
        }
    }

    private static String formatCountdownText(long remainingMillis) {
        return ClaudeCodeGuiBundle.message("codex.nativeDiff.remainingTime", formatRemaining(remainingMillis));
    }

    static String formatRemaining(long remainingMillis) {
        long clamped = Math.max(0L, remainingMillis);
        long totalSeconds = (clamped + 999L) / 1000L;
        long minutes = totalSeconds / 60L;
        long seconds = totalSeconds % 60L;
        return String.format("%d:%02d", minutes, seconds);
    }

    @Override
    protected void doOKAction() {
        super.doOKAction();
        complete(ReviewQueue.Decision.ACCEPT);
    }

    @Override
    public void doCancelAction() {
        super.doCancelAction();
        complete(ReviewQueue.Decision.DECLINE);
    }

    private void complete(ReviewQueue.Decision decision) {
        if (!answered) {
            answered = true;
            answer.accept(decision);
        }
    }

    @Override
    protected void dispose() {
        if (countdownTimer != null) {
            countdownTimer.stop();
            countdownTimer = null;
        }
        super.dispose();
    }

    @Override
    public void close() {
        if (!isDisposed()) {
            doCancelAction();
        }
    }
}
