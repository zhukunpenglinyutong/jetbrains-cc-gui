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
import javax.swing.BorderFactory;
import javax.swing.BoxLayout;
import javax.swing.JComponent;
import javax.swing.JPanel;
import javax.swing.Timer;
import java.awt.BorderLayout;
import java.awt.Dimension;
import java.awt.Font;
import java.awt.event.ActionEvent;
import java.nio.file.Path;
import java.util.function.Consumer;

/** Native IDE dialog; the two documents are previews, never the target file. */
final class ReviewDialog extends DialogWrapper implements ReviewQueue.Window {
    private static final int COUNTDOWN_REFRESH_MS = 1000;

    private final Project project;
    private final FilePreview preview;
    private final Path workingDirectory;
    private final String chatTitle;
    private final int total;
    private final boolean isFinalStep;
    private final boolean allowAcceptForSession;
    private final long deadlineMillis;
    private final Consumer<ReviewQueue.Decision> answer;
    private boolean answered;
    private JBLabel countdownLabel;
    private Timer countdownTimer;

    ReviewDialog(
            Project project,
            FilePreview preview,
            Path workingDirectory,
            String chatTitle,
            int position,
            int total,
            boolean allowAcceptForSession,
            long deadlineMillis,
            Consumer<ReviewQueue.Decision> answer
    ) {
        super(project, false);
        this.project = project;
        this.preview = preview;
        this.workingDirectory = workingDirectory;
        this.chatTitle = chatTitle == null ? "" : chatTitle.trim();
        this.total = total;
        this.isFinalStep = position >= total;
        this.allowAcceptForSession = allowAcceptForSession;
        this.deadlineMillis = deadlineMillis;
        this.answer = answer;
        String displayPath = displayPath(preview);
        String kindLabel = kindLabel(preview.kind());
        String baseTitle = total > 1
                ? ClaudeCodeGuiBundle.message(
                        "codex.nativeDiff.titleWithProgress", position, total, kindLabel, displayPath)
                : ClaudeCodeGuiBundle.message("codex.nativeDiff.title", kindLabel, displayPath);
        setTitle(formatWindowTitle(this.chatTitle, baseTitle));
        if (!isFinalStep) {
            setOKButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.nextFile"));
            setCancelButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.rejectBatch"));
        } else if (total > 1) {
            setOKButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.acceptAll", total));
            setCancelButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.rejectBatch"));
        } else {
            setOKButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.accept"));
            setCancelButtonText(ClaudeCodeGuiBundle.message("codex.nativeDiff.reject"));
        }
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
        String beforeLabel = preview.kind() == FilePreview.Kind.ADD
                ? ClaudeCodeGuiBundle.message("codex.nativeDiff.beforeNew")
                : ClaudeCodeGuiBundle.message("codex.nativeDiff.before");
        String afterLabel = preview.kind() == FilePreview.Kind.DELETE
                ? ClaudeCodeGuiBundle.message("codex.nativeDiff.afterDeleted")
                : ClaudeCodeGuiBundle.message("codex.nativeDiff.after");
        String requestTitle = "[" + kindLabel(preview.kind()) + "] " + displayPath(preview);
        SimpleDiffRequest request = new SimpleDiffRequest(
                requestTitle,
                factory.create(project, preview.before(), type),
                factory.create(project, preview.after(), type),
                beforeLabel,
                afterLabel);
        request.putUserData(DiffUserDataKeys.FORCE_READ_ONLY, true);
        panel.setRequest(request);
        panel.getComponent().setPreferredSize(new Dimension(1050, 650));

        JPanel container = new JPanel(new BorderLayout(0, 6));
        JPanel headerPanel = new JPanel();
        headerPanel.setLayout(new BoxLayout(headerPanel, BoxLayout.Y_AXIS));
        headerPanel.setBorder(BorderFactory.createEmptyBorder(2, 2, 4, 2));
        JBLabel originLabel = new JBLabel(formatOriginBanner(chatTitle, workingDirectory));
        originLabel.setFont(originLabel.getFont().deriveFont(Font.BOLD));
        headerPanel.add(originLabel);
        if (isFinalStep && allowAcceptForSession) {
            JBLabel scopeLabel = new JBLabel(formatSessionScopeHint(chatTitle, workingDirectory));
            scopeLabel.setForeground(UIUtil.getContextHelpForeground());
            headerPanel.add(scopeLabel);
        }
        container.add(headerPanel, BorderLayout.NORTH);
        container.add(panel.getComponent(), BorderLayout.CENTER);
        if (deadlineMillis > 0L) {
            countdownLabel = new JBLabel(formatCountdownText(deadlineMillis - System.currentTimeMillis()));
            countdownLabel.setForeground(UIUtil.getContextHelpForeground());
            countdownTimer = new Timer(COUNTDOWN_REFRESH_MS, event -> updateCountdown());
            countdownTimer.setRepeats(true);
            countdownTimer.start();
            container.add(countdownLabel, BorderLayout.SOUTH);
        }
        return container;
    }

    static String formatWindowTitle(String chatTitle, String baseTitle) {
        if (chatTitle == null || chatTitle.isBlank()) {
            return baseTitle;
        }
        return "[" + chatTitle.trim() + "] " + baseTitle;
    }

    static String formatOriginBanner(String chatTitle, Path workingDirectory) {
        String tab = chatTitle != null && !chatTitle.isBlank() ? chatTitle.trim() : "Codex";
        String dir = workingDirectory != null ? workingDirectory.toString() : "";
        return ClaudeCodeGuiBundle.message("codex.nativeDiff.originBanner", tab, dir);
    }

    static String formatSessionScopeHint(String chatTitle, Path workingDirectory) {
        String tab = chatTitle != null && !chatTitle.isBlank() ? chatTitle.trim() : "Codex";
        String dir = workingDirectory != null ? workingDirectory.toString() : "";
        return ClaudeCodeGuiBundle.message("codex.nativeDiff.sessionScopeHint", tab, dir);
    }

    @Override
    protected @NotNull Action[] createActions() {
        if (!isFinalStep || !allowAcceptForSession) {
            return new Action[]{getOKAction(), getCancelAction()};
        }
        String sessionLabel = total > 1
                ? ClaudeCodeGuiBundle.message("codex.nativeDiff.acceptAllForSession")
                : ClaudeCodeGuiBundle.message("codex.nativeDiff.acceptForSession");
        DialogWrapperAction acceptForSessionAction = new DialogWrapperAction(sessionLabel) {
            @Override
            protected void doAction(ActionEvent event) {
                complete(ReviewQueue.Decision.ACCEPT_FOR_SESSION);
                close(NEXT_USER_EXIT_CODE);
            }
        };
        return new Action[]{getOKAction(), acceptForSessionAction, getCancelAction()};
    }

    private static String displayPath(FilePreview preview) {
        if (preview.relativePath() != null && !preview.relativePath().isEmpty()) {
            return preview.relativePath();
        }
        return preview.path().getFileName() == null
                ? preview.path().toString()
                : preview.path().getFileName().toString();
    }

    private static String kindLabel(FilePreview.Kind kind) {
        return switch (kind) {
            case ADD -> ClaudeCodeGuiBundle.message("codex.nativeDiff.kind.add");
            case DELETE -> ClaudeCodeGuiBundle.message("codex.nativeDiff.kind.delete");
            case UPDATE -> ClaudeCodeGuiBundle.message("codex.nativeDiff.kind.update");
        };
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
