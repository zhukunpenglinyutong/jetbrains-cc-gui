package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.util.concurrency.AppExecutorUtil;
import java.nio.file.Path;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.LongSupplier;

/** Binds the batch coordinator to this chat's project and native Codex bridge. */
public final class NativeFileReview {
    private static final Logger LOG = Logger.getInstance(NativeFileReview.class);
    private final ReviewQueue queue;

    public NativeFileReview(HandlerContext context, LongSupplier timeoutSeconds) {
        queue = new ReviewQueue(new ReviewQueue.Environment() {
            public Path root() { return Path.of(context.getSession().getCwd()); }
            public boolean active() {
                return !context.isDisposed() && context.getProject() != null
                        && !context.getProject().isDisposed();
            }
            public boolean unchanged(FilePreview file) {
                if (!file.unchanged()) return false;
                return ApplicationManager.getApplication().runReadAction(
                        (com.intellij.openapi.util.Computable<Boolean>) () -> {
                            FileDocumentManager manager = FileDocumentManager.getInstance();
                            for (Document document : manager.getUnsavedDocuments()) {
                                VirtualFile virtualFile = manager.getFile(document);
                                if (virtualFile != null && Path.of(virtualFile.getPath())
                                        .toAbsolutePath().normalize().equals(file.path())) return false;
                            }
                            return true;
                        });
            }
            public long timeoutMillis() { return TimeUnit.SECONDS.toMillis(timeoutSeconds.getAsLong()); }
            public void execute(Runnable task) { CodexSDKBridge.codexControlExecutor().execute(task); }
            public void ui(Runnable task) { ApplicationManager.getApplication().invokeLater(task); }
            public ReviewQueue.Timer schedule(Runnable task, long delayMillis) {
                ScheduledFuture<?> timer = AppExecutorUtil.getAppScheduledExecutorService()
                        .schedule(task, delayMillis, TimeUnit.MILLISECONDS);
                return () -> timer.cancel(false);
            }
            public ReviewQueue.Window show(FilePreview file, Consumer<Boolean> answer) {
                ReviewDialog dialog = new ReviewDialog(context.getProject(), file, answer);
                dialog.show();
                return dialog;
            }
            public boolean respond(JsonObject event, Path root, boolean accepted) {
                JsonObject result = new JsonObject();
                result.addProperty("decision", accepted ? "accept" : "decline");
                JsonObject response = context.getCodexSDKBridge().respondCodexInteraction(
                        FilePreview.text(event, "channelId"), root.toString(),
                        FilePreview.text(event, "interactionKey"), FilePreview.text(event, "dialogToken"), result);
                if (response == null || response.has("error")) {
                    LOG.warn("Codex 原生差异审批响应失败：" + response);
                    return false;
                }
                return true;
            }
            public void failure(Exception error) {
                LOG.warn("Codex 原生差异预览不可用，本次修改已拒绝", error);
            }
        });
    }

    public boolean handle(String eventJson) { return queue.handle(eventJson); }
    public void cancelAll() { queue.cancelAll(); }
}
