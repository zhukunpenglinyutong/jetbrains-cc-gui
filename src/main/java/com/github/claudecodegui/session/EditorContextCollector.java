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

import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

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

    private boolean isQuickFix = false;

    public EditorContextCollector(Project project) {
        this.project = project;
    }

    public void setQuickFix(boolean quickFix) {
        this.isQuickFix = quickFix;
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
        long deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(SEMANTIC_CONTEXT_BUDGET_MS);
        Runnable scheduleReadAction = () -> {
            if (future.isDone() || this.project.isDisposed()) {
                future.complete(new JsonObject());
                return;
            }
            try {
                // The selection and PSI must belong to the path checked against .gitignore,
                // even if the user switches tabs before the read action runs or retries.
                Editor editor = FileEditorManager.getInstance(this.project).getSelectedTextEditor();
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

    /**
     * Build the context JSON object.
     */
    private JsonObject buildContextJson(Editor editor, String activeFile, long deadlineNanos) {
        /*
         * ========== Editor Context Information Collection ==========
         *
         * Collects the user's working environment in the IDEA editor to help AI
         * understand the current code context. This information is built into JSON
         * format and appended to the system prompt sent to AI.
         *
         * Collected information is organized in four priority layers:
         * 1. active (currently active file) - Highest priority, AI's primary focus
         * 2. selection (user-selected code) - If present, the core target for AI analysis
         * 3. semantic (PSI semantic info) - Code structure, references, inheritance, etc.
         * 4. others (other open files) - Lowest priority, potential context references
         */

        List<String> allOpenedFiles = EditorFileUtils.getOpenedFiles(this.project);
        if (editor != null && editor.isDisposed()) {
            editor = null;
        }

        // Get cached .gitignore matcher for filtering sensitive files
        IgnoreRuleMatcher gitIgnoreMatcher = IgnoreRuleMatcher.forProjectSafe(this.project.getBasePath());

        JsonObject openedFilesJson = new JsonObject();

        // Check if the active file is ignored by .gitignore
        boolean activeFileIgnored = activeFile != null && gitIgnoreMatcher != null
                && gitIgnoreMatcher.isFileIgnored(activeFile);

        if (activeFile != null && !activeFileIgnored) {
            // Add the currently active file path
            openedFilesJson.addProperty("active", activeFile);
            LOG.debug("Current active file: " + activeFile);

            Map<String, Object> selectionInfo = EditorFileUtils.getEditorSelection(editor);
            if (selectionInfo != null) {
                JsonObject selectionJson = new JsonObject();
                selectionJson.addProperty("startLine", (Integer) selectionInfo.get("startLine"));
                selectionJson.addProperty("endLine", (Integer) selectionInfo.get("endLine"));
                selectionJson.addProperty("selectedText", (String) selectionInfo.get("selectedText"));
                openedFilesJson.add("selection", selectionJson);
                LOG.debug("Code selection detected: lines " +
                    selectionInfo.get("startLine") + "-" + selectionInfo.get("endLine"));
            }

            // Collect PSI semantic context (all files)
            if (this.psiContextEnabled && editor != null) {
                try {
                    ContextCollector semanticCollector = new ContextCollector();
                    JsonObject semanticContext = semanticCollector.collectSemanticContext(editor, this.project, deadlineNanos);
                    if (semanticContext != null && semanticContext.size() > 0) {
                        // Merge semantic context properties directly into main object
                        for (String key : semanticContext.keySet()) {
                            openedFilesJson.add(key, semanticContext.get(key));
                        }
                        LOG.debug("PSI semantic context merged for: " + activeFile);
                    }
                } catch (Exception e) {
                    ContextCollector.rethrowIfCanceled(e);
                    LOG.warn("Failed to collect PSI semantic context: " + e.getMessage());
                }
            }
        } else if (activeFileIgnored) {
            LOG.debug("Active file is .gitignore'd, skipping: " + activeFile);
        }

        // Add other open files (excluding the active file and .gitignore'd files)
        JsonArray othersArray = new JsonArray();
        for (String file : allOpenedFiles) {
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
                JsonObject workspaceContext = WorkspaceContextCollector.collectWorkspaceContext(this.project);
                if (workspaceContext != null && workspaceContext.size() > 0) {
                    // Merge workspace context into main object
                    for (String key : workspaceContext.keySet()) {
                        openedFilesJson.add(key, workspaceContext.get(key));
                    }
                    LOG.debug("Workspace context merged: isWorkspace="
                        + (workspaceContext.has("isWorkspace")
                            ? workspaceContext.get("isWorkspace").getAsBoolean() : false));

                    // Determine which subproject the active file belongs to
                    if (activeFile != null && workspaceContext.has("isWorkspace")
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

        if (this.isQuickFix) {
            openedFilesJson.addProperty("isQuickFix", true);
        }

        return openedFilesJson;
    }

}
