package com.github.claudecodegui.permission.nativeDiff;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.provider.codex.CodexInteractionRegistry;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.util.WslPathUtil;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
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
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.function.Consumer;
import java.util.function.Function;
import java.util.function.LongSupplier;

/** Binds the batch coordinator to this chat's project and native Codex bridge. */
public final class NativeFileReview {
    private static final Logger LOG = Logger.getInstance(NativeFileReview.class);
    private static final String NOTIFICATION_GROUP_ID = "CC GUI Notifications";
    private static final List<String> RECEIPT_CHANGE_STRING_FIELDS = List.of(
            "path", "file_path", "filePath", "movePath", "move_path", "newPath", "new_path");
    private static final List<String> RECEIPT_KIND_STRING_FIELDS = List.of(
            "type", "movePath", "move_path", "newPath", "new_path");
    private static final List<String> RECEIPT_TOP_LEVEL_FIELDS = List.of(
            "channelId", "rootThreadId", "threadId", "turnId", "itemId", "interactionKey");

    private final ReviewQueue queue;

    public NativeFileReview(HandlerContext context, LongSupplier timeoutSeconds) {
        queue = new ReviewQueue(new ReviewQueue.Environment() {
            @Override
            public Path root() {
                String sessionCwd = context.getSession() == null ? null : context.getSession().getCwd();
                String projectBase = context.getProject() == null ? null : context.getProject().getBasePath();
                Path resolved = FilePreview.normalizeRootPath(sessionCwd, projectBase);
                if (resolved == null && ((sessionCwd != null && !sessionCwd.isBlank())
                        || (projectBase != null && !projectBase.isBlank()))) {
                    LOG.warn("[CodexNativeDiff] Invalid working directory path: "
                            + (sessionCwd != null && !sessionCwd.isBlank() ? sessionCwd : projectBase));
                }
                return resolved;
            }

            @Override
            public String chatTitle() {
                String title = context.getContentTitle();
                if (title != null && !title.isBlank()) {
                    return title.trim();
                }
                ClaudeSession session = context.getSession();
                if (session != null && session.getChannelId() != null && !session.getChannelId().isBlank()) {
                    return session.getChannelId().trim();
                }
                Project project = context.getProject();
                return project != null && project.getName() != null ? project.getName() : "";
            }

            @Override
            public Object capturePageBinding() {
                return context.captureJavaScriptExecutor();
            }

            @Override
            public String currentToken(String interactionKey) {
                CodexSDKBridge bridge = context.getCodexSDKBridge();
                if (bridge == null) {
                    return null;
                }
                CodexInteractionRegistry.PageToken token =
                        bridge.currentCodexInteractionPageToken(interactionKey);
                return token == null ? null : token.token();
            }

            @Override
            public long currentTokenVersion(String interactionKey) {
                CodexSDKBridge bridge = context.getCodexSDKBridge();
                if (bridge == null) {
                    return 0L;
                }
                CodexInteractionRegistry.PageToken token =
                        bridge.currentCodexInteractionPageToken(interactionKey);
                return token == null ? 0L : token.version();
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
                // Snapshot unsaved local document paths inside a short read action;
                // perform all filesystem identity checks (Files.isSameFile) off the UI thread.
                List<String> unsavedPaths = ApplicationManager.getApplication()
                        .runReadAction((Computable<List<String>>) () -> {
                            FileDocumentManager manager = FileDocumentManager.getInstance();
                            List<String> paths = new ArrayList<>();
                            for (Document document : manager.getUnsavedDocuments()) {
                                VirtualFile virtualFile = manager.getFile(document);
                                if (virtualFile != null && virtualFile.isInLocalFileSystem()) {
                                    paths.add(virtualFile.getPath());
                                }
                            }
                            return paths;
                        });
                String targetVfs = WslPathUtil.toVfsPath(file.path().toAbsolutePath().normalize().toString());
                for (String unsavedPath : unsavedPaths) {
                    if (sameLocalFile(unsavedPath, file, targetVfs)) {
                        return false;
                    }
                }
                return true;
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
                    Path workingDirectory,
                    String chatTitle,
                    int position,
                    int total,
                    boolean allowAcceptForSession,
                    long deadlineMillis,
                    Consumer<ReviewQueue.Decision> answer
            ) {
                ReviewDialog dialog = new ReviewDialog(
                        context.getProject(),
                        file,
                        workingDirectory,
                        chatTitle,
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
                        result,
                        event.has("deliverySequence") ? event.get("deliverySequence").getAsLong() : -1L);
                ReviewQueue.ReplyResult reply = ReviewQueue.ReplyResult.fromAcknowledgement(response);
                if (!reply.delivered()) {
                    LOG.warn("[CodexNativeDiff] Codex file approval response not delivered: " + response);
                }
                return reply;
            }

            @Override
            public boolean fallback(String rawEventJson, Object pageBinding) {
                if (rawEventJson == null || rawEventJson.isBlank()) {
                    return false;
                }
                if (pageBinding instanceof HandlerContext.JsSender sender) {
                    String escaped = context.escapeJs(rawEventJson);
                    String script = "if (typeof window.onCodexRuntimeEvent === 'function') { "
                            + "window.onCodexRuntimeEvent('" + escaped + "'); "
                            + "} else { "
                            + "window.__pendingCodexRuntimeEvents = window.__pendingCodexRuntimeEvents || []; "
                            + "window.__pendingCodexRuntimeEvents.push('" + escaped + "'); "
                            + "}";
                    return sender.send(script);
                }
                context.callJavaScript("onCodexRuntimeEvent", context.escapeJs(rawEventJson));
                return true;
            }

            @Override
            public void recordDecision(JsonObject event, ReviewQueue.Decision decision, boolean timedOut) {
                if (event == null || decision == null || !active()) {
                    return;
                }
                JsonObject receiptEvent = buildDecisionReceiptEvent(event, decision, timedOut);
                context.callJavaScript("onCodexRuntimeEvent", context.escapeJs(receiptEvent.toString()));
            }

            @Override
            public void notifyOutcome(ReviewQueue.OutcomeNotice notice, String detail) {
                Project project = context.getProject();
                if (project == null || project.isDisposed()) {
                    return;
                }
                String message = switch (notice) {
                    case DELIVERY_UNCONFIRMED -> ClaudeCodeGuiBundle.message("codex.nativeDiff.unconfirmed");
                    case DECLINE_FAILED -> ClaudeCodeGuiBundle.message("codex.nativeDiff.declineFailed");
                    case CONFLICTING_FILE_CHANGES -> ClaudeCodeGuiBundle.message(
                            "codex.nativeDiff.conflictDetected",
                            detail == null ? "" : detail);
                    case STALE_PREVIEW -> ClaudeCodeGuiBundle.message(
                            "codex.nativeDiff.stalePreview",
                            detail == null ? "" : detail);
                };
                LOG.warn("[CodexNativeDiff] " + notice + (detail == null || detail.isEmpty() ? "" : ": " + detail));
                ApplicationManager.getApplication().invokeLater(() -> {
                    if (project.isDisposed()) {
                        return;
                    }
                    try {
                        NotificationGroupManager manager = NotificationGroupManager.getInstance();
                        NotificationGroup group = manager == null ? null
                                : manager.getNotificationGroup(NOTIFICATION_GROUP_ID);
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

    /** Revalidate the original file snapshots on the control executor for web fallback answers. */
    public JsonObject respondFromWebview(String key, long sequence, String token, JsonObject result,
            Function<JsonObject, JsonObject> dispatch) {
        return queue.respondFromWebview(key, sequence, token, result, dispatch);
    }

    /**
     * Builds a compact non-prompting runtime event so the webview chat journal can record
     * the native decision receipt (with file targets) without reopening any dialog or shipping
     * full patch contents over JCEF.
     */
    static JsonObject buildDecisionReceiptEvent(
            JsonObject sourceEvent,
            ReviewQueue.Decision decision,
            boolean timedOut
    ) {
        JsonObject receipt = new JsonObject();
        receipt.addProperty("kind", "interactionDecisionRecorded");
        for (String field : RECEIPT_TOP_LEVEL_FIELDS) {
            String value = FilePreview.text(sourceEvent, field);
            if (!value.isEmpty()) {
                receipt.addProperty(field, value);
            }
        }
        if (sourceEvent.has("deliverySequence") && sourceEvent.get("deliverySequence").isJsonPrimitive()) {
            receipt.add("deliverySequence", sourceEvent.get("deliverySequence").deepCopy());
        }
        receipt.addProperty("decision", decision.wireValue());
        receipt.addProperty("timedOut", timedOut);

        JsonObject payload = new JsonObject();
        JsonObject sourcePayload = sourceEvent.has("payload") && sourceEvent.get("payload").isJsonObject()
                ? sourceEvent.getAsJsonObject("payload") : null;
        String method = sourcePayload == null ? "" : FilePreview.text(sourcePayload, "method");
        payload.addProperty("method", method.isEmpty() ? "item/fileChange/requestApproval" : method);

        JsonObject compactParams = new JsonObject();
        JsonObject sourceParams = sourcePayload != null
                && sourcePayload.has("params") && sourcePayload.get("params").isJsonObject()
                ? sourcePayload.getAsJsonObject("params") : null;
        if (sourceParams != null) {
            for (String idField : List.of("itemId", "item_id", "callId", "call_id",
                    "threadId", "thread_id", "turnId", "turn_id")) {
                String value = FilePreview.text(sourceParams, idField);
                if (!value.isEmpty()) {
                    compactParams.addProperty(idField, value);
                }
            }
            if (sourceParams.has("proposedChanges") && sourceParams.get("proposedChanges").isJsonArray()) {
                JsonArray compactChanges = new JsonArray();
                for (JsonElement element : sourceParams.getAsJsonArray("proposedChanges")) {
                    if (element == null || !element.isJsonObject()) {
                        continue;
                    }
                    JsonObject entry = element.getAsJsonObject();
                    JsonObject compactEntry = new JsonObject();
                    for (String field : RECEIPT_CHANGE_STRING_FIELDS) {
                        String value = FilePreview.text(entry, field);
                        if (!value.isEmpty()) {
                            compactEntry.addProperty(field, value);
                        }
                    }
                    if (entry.has("kind")) {
                        if (entry.get("kind").isJsonPrimitive()) {
                            compactEntry.add("kind", entry.get("kind").deepCopy());
                        } else if (entry.get("kind").isJsonObject()) {
                            JsonObject srcKind = entry.getAsJsonObject("kind");
                            JsonObject compactKind = new JsonObject();
                            for (String field : RECEIPT_KIND_STRING_FIELDS) {
                                String value = FilePreview.text(srcKind, field);
                                if (!value.isEmpty()) {
                                    compactKind.addProperty(field, value);
                                }
                            }
                            compactEntry.add("kind", compactKind);
                        }
                    }
                    compactChanges.add(compactEntry);
                }
                compactParams.add("proposedChanges", compactChanges);
            }
        }
        payload.add("params", compactParams);
        receipt.add("payload", payload);
        return receipt;
    }

    /**
     * Checks whether an unsaved editor document refers to the same physical file as {@code file},
     * accounting for symlinks and case-insensitive volume aliases. Intended to run off the UI thread.
     */
    static boolean sameLocalFile(String virtualFilePath, FilePreview file, String targetVfs) {
        if (virtualFilePath == null || virtualFilePath.isEmpty() || file == null) {
            return false;
        }
        String normalizedVfs = WslPathUtil.toVfsPath(virtualFilePath);
        if (targetVfs != null && targetVfs.equals(normalizedVfs)) {
            return true;
        }
        try {
            Path docPath = Path.of(virtualFilePath).toAbsolutePath().normalize();
            return FilePreview.samePhysicalPath(docPath, file.path(), file.realRoot());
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
