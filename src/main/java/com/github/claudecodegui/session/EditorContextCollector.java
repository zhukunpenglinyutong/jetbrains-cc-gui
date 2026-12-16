package com.github.claudecodegui.session;

import com.github.claudecodegui.handler.context.ContextCollector;
import com.github.claudecodegui.handler.context.WorkspaceContextCollector;
import com.github.claudecodegui.ui.toolwindow.ToolWindowLifecycleDisposableService;
import com.github.claudecodegui.util.EditorFileUtils;
import com.github.claudecodegui.util.IgnoreRuleMatcher;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.application.ModalityState;
import com.intellij.openapi.application.NonBlockingReadAction;
import com.intellij.openapi.application.ReadAction;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileEditor.FileEditorManager;
import com.intellij.openapi.vfs.VirtualFile;
import com.intellij.openapi.progress.ProcessCanceledException;
import com.intellij.openapi.project.Project;
import com.intellij.util.concurrency.AppExecutorUtil;
import org.jetbrains.concurrency.CancellablePromise;

import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;

/**
 * Editor context collector.
 * Collects context information from the IDE editor (open files, selected code, etc.).
 * Also collects workspace/multi-project information when the workspace plugin is available.
 */
public class EditorContextCollector {
    private static final Logger LOG = Logger.getInstance(EditorContextCollector.class);

    /**
     * Maximum time a chat send waits for editor context collection before starting without it.
     */
    public static final long EDITOR_CONTEXT_MAX_WAIT_MS = 3000;

    // Budget for one semantic scan attempt. The deadline is fixed before submission so a
    // ReadAction that gets canceled and restarted (PSI commits, dumb-mode churn) inherits
    // it instead of paying the full cost again per attempt.
    private static final long SEMANTIC_CONTEXT_BUDGET_MS = 2000;

    private final Project project;
    private boolean psiContextEnabled = true;
    private boolean autoOpenFileEnabled = true;
    private boolean workspaceContextEnabled = true;

    private final QuickFixTarget target;
    // One collector per send. Publish an independent snapshot before expensive PSI work starts.
    private volatile JsonObject quickFixFallback;

    public EditorContextCollector(Project project) {
        this(project, null);
    }

    EditorContextCollector(Project project, QuickFixTarget target) {
        this.project = project;
        this.target = target;
    }

    JsonObject contextForDispatch(JsonObject collected) {
        if (target == null) {
            return collected;
        }
        if (project != null && project.isDisposed()) {
            return null;
        }
        return collected.has("isQuickFix") && collected.has("active") ? collected : quickFixFallback;
    }

    public void setPsiContextEnabled(boolean enabled) {
        this.psiContextEnabled = enabled;
    }

    /**
     * Set whether auto open file (editor context collection) is enabled.
     * When disabled, collectContext() returns an empty object and AI receives no editor context.
     */
    public void setAutoOpenFileEnabled(boolean enabled) {
        this.autoOpenFileEnabled = enabled;
    }

    /**
     * Set whether workspace context collection is enabled.
     * When enabled, multi-project workspace information is collected and added to context.
     */
    public void setWorkspaceContextEnabled(boolean enabled) {
        this.workspaceContextEnabled = enabled;
    }

    /**
     * Asynchronously collect editor context information.
     *
     * <p>Returns an empty object if {@code autoOpenFileEnabled} is false, the project is unavailable
     * or disposed, or context collection fails or is cancelled.
     *
     * @return future completed with collected editor context JSON
     */
    public CompletableFuture<JsonObject> collectContext() {
        CompletableFuture<JsonObject> future = new CompletableFuture<>();

        // If the user has disabled the auto open file toggle, skip all editor context collection
        if (!this.autoOpenFileEnabled) {
            LOG.info("Auto open file disabled, skipping editor context collection");
            future.complete(new JsonObject());
            return future;
        }

        Application application = ApplicationManager.getApplication();
        if (application == null || this.project == null || this.project.isDisposed()) {
            future.complete(new JsonObject());
            return future;
        }

        // Fix the monotonic deadline before scheduling so ReadAction restarts due to PSI
        // commits or dumb-mode churn inherit the same budget instead of resetting it.
        long deadlineNanos = ContextCollector.computeDeadlineNanos(SEMANTIC_CONTEXT_BUDGET_MS);
        Runnable scheduleReadAction = () -> {
            if (future.isDone() || this.project.isDisposed()) {
                future.complete(new JsonObject());
                return;
            }
            try {
                // The selection and PSI must belong to the path checked against .gitignore,
                // even if the user switches tabs before the read action runs or retries.
                Editor editor = target != null ? target.editor()
                        : FileEditorManager.getInstance(this.project).getSelectedTextEditor();
                VirtualFile file = editor == null ? null : FileDocumentManager.getInstance().getFile(editor.getDocument());
                String activeFile = editor == null ? EditorFileUtils.getCurrentActiveFile(this.project)
                        : file == null ? null : file.getPath();

                NonBlockingReadAction<JsonObject> readAction = ReadAction
                    .nonBlocking(() -> {
                        if (future.isDone() || this.project.isDisposed()) {
                            return new JsonObject();
                        }
                        try {
                            return this.buildContextJson(editor, activeFile, deadlineNanos);
                        } catch (Exception e) {
                            ContextCollector.rethrowIfCanceled(e);
                            LOG.warn("Failed to get file info: " + e.getMessage());
                            return new JsonObject();
                        }
                    })
                    .expireWhen(() -> future.isDone() || this.project.isDisposed());

                ToolWindowLifecycleDisposableService disposable = ToolWindowLifecycleDisposableService.getInstance(this.project);
                if (disposable != null) {
                    readAction = readAction.expireWith(disposable);
                }

                CancellablePromise<JsonObject> promise = readAction
                    .submit(AppExecutorUtil.getAppExecutorService());
                // Registration also handles a timeout that raced with submit().
                future.whenComplete((result, failure) -> {
                    if (failure != null) {
                        promise.cancel();
                    }
                });
                promise
                    .onSuccess(future::complete)
                    .onError(err -> {
                        if (!future.isDone()) {
                            if (!(err instanceof ProcessCanceledException) && !(err instanceof CancellationException)) {
                                LOG.warn("Failed to collect editor context: " + err.getMessage());
                            }
                            future.complete(new JsonObject());
                        }
                    });
            } catch (ProcessCanceledException e) {
                future.complete(new JsonObject());
                throw e;
            } catch (Exception t) {
                LOG.warn("Failed to schedule editor context collection: " + t.getMessage(), t);
                future.complete(new JsonObject());
            }
        };

        // Return before touching editor services so the caller can arm the timeout even on EDT.
        application.invokeLater(scheduleReadAction, ModalityState.any());
        return future;
    }

    /** Publish only an allowed active file and its selection before starting optional analysis. */
    JsonObject collectActiveFile(Editor editor, String activeFile, IgnoreRuleMatcher matcher) {
        JsonObject files = new JsonObject();
        if (!autoOpenFileEnabled || activeFile == null || activeFile.isBlank()
                || (matcher != null && matcher.isFileIgnored(activeFile))
                || (target != null && !target.matches(editor, activeFile))) {
            quickFixFallback = null;
            return files;
        }
        // Quick Fix keeps its captured range even if the caret or selection moved since.
        Map<String, Object> selection = target != null ? target.selectionInfo() : EditorFileUtils.getEditorSelection(editor);
        if (target != null && target.selection() && selection == null) {
            // An unreadable selection must not become a whole-file request.
            quickFixFallback = null;
            return files;
        }
        files.addProperty("active", activeFile);
        if (selection != null) {
            JsonObject selected = new JsonObject();
            selected.addProperty("startLine", (Integer) selection.get("startLine"));
            selected.addProperty("endLine", (Integer) selection.get("endLine"));
            selected.addProperty("selectedText", (String) selection.get("selectedText"));
            files.add("selection", selected);
        }
        if (target != null) {
            files.addProperty("isQuickFix", true);
            if (selection == null && psiContextEnabled) {
                files.add("currentWindow", ContextCollector.getCodeWindow(editor, editor.getDocument()));
            }
            quickFixFallback = files.deepCopy();
        }
        return files;
    }

    private JsonObject buildContextJson(Editor editor, String activeFile, long deadlineNanos) {
        if (editor != null && editor.isDisposed()) {
            editor = null;
        }
        IgnoreRuleMatcher gitIgnoreMatcher = IgnoreRuleMatcher.forProjectSafe(project.getBasePath());
        JsonObject openedFilesJson = collectActiveFile(editor, activeFile, gitIgnoreMatcher);
        // Only Quick Fix uses PSI. It does not need workspace metadata or other open tabs.
        if (target != null) {
            if (psiContextEnabled && openedFilesJson.has("active") && editor != null) {
                JsonObject semantic = new ContextCollector().collectSemanticContext(editor, project, deadlineNanos);
                for (String key : semantic.keySet()) {
                    openedFilesJson.add(key, semantic.get(key));
                }
            }
            return openedFilesJson;
        }

        // Add other open files (excluding the active file and .gitignore'd files)
        JsonArray othersArray = new JsonArray();
        for (String file : EditorFileUtils.getOpenedFiles(this.project)) {
            if (!file.equals(activeFile)
                    && (gitIgnoreMatcher == null || !gitIgnoreMatcher.isFileIgnored(file))) {
                othersArray.add(file);
            }
        }
        if (othersArray.size() > 0) {
            openedFilesJson.add("others", othersArray);
            LOG.debug("Other opened files count: " + othersArray.size());
        }

        // Collect workspace/multi-project context
        if (this.workspaceContextEnabled && !ContextCollector.isDeadlineExceeded(deadlineNanos)) {
            try {
                JsonObject workspaceContext = WorkspaceContextCollector.collectWorkspaceContext(this.project, deadlineNanos);
                if (workspaceContext != null && workspaceContext.size() > 0) {
                    // Merge workspace context into main object
                    for (String key : workspaceContext.keySet()) {
                        openedFilesJson.add(key, workspaceContext.get(key));
                    }
                    LOG.debug("Workspace context merged: isWorkspace="
                        + (workspaceContext.has("isWorkspace")
                            ? workspaceContext.get("isWorkspace").getAsBoolean() : false));

                    // Determine which subproject the active file belongs to
                    if (openedFilesJson.has("active") && !ContextCollector.isDeadlineExceeded(deadlineNanos)
                            && workspaceContext.has("isWorkspace")
                            && workspaceContext.get("isWorkspace").getAsBoolean()) {
                        String subproject = WorkspaceContextCollector.getSubprojectForFile(this.project, activeFile);
                        if (subproject != null) {
                            openedFilesJson.addProperty("activeSubproject", subproject);
                            LOG.debug("Active file belongs to subproject: " + subproject);
                        }
                    }
                }
            } catch (Exception e) {
                ContextCollector.rethrowIfCanceled(e);
                LOG.warn("Failed to collect workspace context: " + e.getMessage());
            }
        }

        return openedFilesJson;
    }

}
