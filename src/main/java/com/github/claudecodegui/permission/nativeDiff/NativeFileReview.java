package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonObject;
import com.intellij.notification.NotificationGroup;
import com.intellij.notification.NotificationGroupManager;
import com.intellij.notification.NotificationType;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.Computable;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.util.concurrency.AppExecutorUtil;

import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;

/** Binds the batch coordinator to this chat's project and native Codex bridge. */
public final class NativeFileReview {
    private static final Logger LOG = Logger.getInstance(NativeFileReview.class);
    private static final String NOTIFICATION_GROUP_ID = "CC GUI Notifications";
    private final ReviewQueue queue;

    public NativeFileReview(HandlerContext context, LongSupplier timeoutSeconds) {
        queue = new ReviewQueue(new ReviewQueue.Environment() {
            @Override
            public Path root() {
                String cwd = context.getSession() == null ? null : context.getSession().getCwd();
                if (cwd == null || cwd.isBlank()) {
                    cwd = context.getProject() == null ? null : context.getProject().getBasePath();
                }
                if (cwd == null || cwd.isBlank()) {
                    return null;
                }
                try {
                    return Path.of(cwd);
                } catch (InvalidPathException e) {
                    LOG.warn("[CodexNativeDiff] Invalid working directory path: " + cwd, e);
                    return null;
                }
            }

            @Override
            public boolean active() {
                return !context.isDisposed()
                        && context.getProject() != null
                        && !context.getProject().isDisposed();
            }

            @Override
            public boolean ownsSession(String channelId) {
                if (!active()) {
                    return false;
                }
                if (channelId == null || channelId.isEmpty()) {
                    return true;
                }
                ClaudeSession session = context.getSession();
                if (session == null) {
                    return false;
                }
                String currentChannel = session.getChannelId();
                return currentChannel == null || currentChannel.isEmpty() || channelId.equals(currentChannel);
            }

            @Override
            public boolean unchanged(FilePreview file) {
                if (!file.unchanged()) {
                    return false;
                }
                String targetVfs = WslPathUtil.toVfsPath(file.path().toAbsolutePath().normalize().toString());
                return ApplicationManager.getApplication().runReadAction((Computable<Boolean>) () -> {
                    FileDocumentManager manager = FileDocumentManager.getInstance();
                    for (Document document : manager.getUnsavedDocuments()) {
                        VirtualFile virtualFile = manager.getFile(document);
                        if (virtualFile == null || !virtualFile.isInLocalFileSystem()) {
                            continue;
                        }
                        if (sameLocalPath(virtualFile.getPath(), file.path(), targetVfs)) {
                            return false;
                        }
                    }
                    return true;
                });
            }

            @Override
            public long timeoutMillis() {
                return TimeUnit.SECONDS.toMillis(timeoutSeconds.getAsLong());
            }

            @Override
            public void execute(Runnable task) {
                CodexSDKBridge.codexControlExecutor().execute(task);
            }

            @Override
            public void ui(Runnable task) {
                ApplicationManager.getApplication().invokeLater(task);
            }

            @Override
            public ReviewQueue.Timer schedule(Runnable task, long delayMillis) {
                ScheduledFuture<?> timer = AppExecutorUtil.getAppScheduledExecutorService()
                        .schedule(task, delayMillis, TimeUnit.MILLISECONDS);
                return () -> timer.cancel(false);
            }

            @Override
            public ReviewQueue.Window show(
                    FilePreview file,
                    int position,
                    int total,
                    boolean allowAcceptForSession,
                    long deadlineMillis,
                    Consumer<ReviewQueue.Decision> answer
            ) {
                ReviewDialog dialog = new ReviewDialog(
                        context.getProject(),
                        file,
                        position,
                        total,
                        allowAcceptForSession,
                        deadlineMillis,
                        answer);
                dialog.show();
                return dialog;
            }

            @Override
            public ReviewQueue.ReplyResult respond(JsonObject event, Path root, ReviewQueue.Decision decision) {
                JsonObject result = new JsonObject();
                result.addProperty("decision", decision.wireValue());
                JsonObject response = context.getCodexSDKBridge().respondCodexInteraction(
                        FilePreview.text(event, "channelId"),
                        root == null ? "" : root.toString(),
                        FilePreview.text(event, "interactionKey"),
                        FilePreview.text(event, "dialogToken"),
                        result);
                ReviewQueue.ReplyResult reply = ReviewQueue.ReplyResult.fromAcknowledgement(response);
                if (!reply.delivered()) {
                    LOG.warn("[CodexNativeDiff] Codex file approval response not delivered: " + response);
                }
                return reply;
            }

            @Override
            public void fallback(String rawEventJson) {
                if (rawEventJson == null || rawEventJson.isBlank()) {
                    return;
                }
                context.callJavaScript("onCodexRuntimeEvent", context.escapeJs(rawEventJson));
            }

            @Override
            public void notifyOutcome(ReviewQueue.OutcomeNotice notice, String detail) {
                Project project = context.getProject();
                if (project == null || project.isDisposed()) {
                    return;
                }
                String key = notice == ReviewQueue.OutcomeNotice.DELIVERY_UNCONFIRMED
                        ? "codex.nativeDiff.unconfirmed"
                        : "codex.nativeDiff.declineFailed";
                String message = ClaudeCodeGuiBundle.message(key);
                LOG.warn("[CodexNativeDiff] " + notice + (detail == null || detail.isEmpty() ? "" : ": " + detail));
                ApplicationManager.getApplication().invokeLater(() -> {
                    if (project.isDisposed()) {
                        return;
                    }
                    try {
                        NotificationGroupManager manager = NotificationGroupManager.getInstance();
                        NotificationGroup group = manager == null ? null : manager.getNotificationGroup(NOTIFICATION_GROUP_ID);
                        if (group != null) {
                            group.createNotification(message, NotificationType.WARNING).notify(project);
                        }
                    } catch (RuntimeException e) {
                        LOG.debug("[CodexNativeDiff] Unable to show notification: " + e.getMessage());
                    }
                });
            }

            @Override
            public void failure(Exception error) {
                LOG.warn("[CodexNativeDiff] Native diff preview unavailable; falling back to webview approval dialog",
                        error);
            }
        });
    }

    private static boolean sameLocalPath(String virtualFilePath, Path targetPath, String targetVfs) {
        if (virtualFilePath == null || virtualFilePath.isEmpty()) {
            return false;
        }
        String normalizedVfs = WslPathUtil.toVfsPath(virtualFilePath);
        if (targetVfs != null && targetVfs.equals(normalizedVfs)) {
            return true;
        }
        try {
            return Path.of(virtualFilePath).toAbsolutePath().normalize().equals(targetPath);
        } catch (InvalidPathException ignored) {
            return false;
        }
    }

    public boolean handle(String eventJson) {
        return queue.handle(eventJson);
    }

    public void cancelAll() {
        queue.cancelAll();
    }
}
