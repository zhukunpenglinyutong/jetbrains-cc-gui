package com.github.claudecodegui.handler.context;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.codeInsight.daemon.impl.HighlightInfo;
import com.intellij.codeInsight.intention.IntentionAction;
import com.intellij.codeInsight.intention.IntentionManager;
import com.intellij.lang.annotation.HighlightSeverity;
import com.intellij.lang.injection.InjectedLanguageManager;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.ex.MarkupModelEx;
import com.intellij.openapi.editor.impl.DocumentMarkupModel;
import com.intellij.openapi.editor.markup.RangeHighlighter;
import com.intellij.openapi.progress.ProcessCanceledException;
import com.intellij.openapi.progress.ProgressManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.TextRange;
import com.intellij.psi.*;
import com.intellij.psi.util.PsiTreeUtil;
import org.jetbrains.annotations.NotNull;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.util.HashSet;
import java.util.List;
import java.util.Set;
import java.util.concurrent.TimeUnit;

/**
 * Context collector with optional Java plugin support.
 * Works in all JetBrains IDEs (IDEA, PyCharm, WebStorm, etc.)
 */
public class ContextCollector {

    private static final Logger LOG = Logger.getInstance(ContextCollector.class);

    // Check if Java plugin is available (for PyCharm, WebStorm compatibility)
    private static final boolean JAVA_PLUGIN_AVAILABLE = isJavaPluginAvailable();
    private static Method collectJavaContextMethod;
    private static Method collectFocusedContextMethod;

    private static final boolean PYTHON_PLUGIN_AVAILABLE = isPythonPluginAvailable();
    private static Method collectPythonContextMethod;

    static {
        if (JAVA_PLUGIN_AVAILABLE) {
            try {
                Class<?> javaCollectorClass = Class.forName(
                    "com.github.claudecodegui.handler.context.JavaContextCollector");
                collectJavaContextMethod = javaCollectorClass.getMethod(
                    "collectJavaContext",
                    JsonObject.class, Editor.class, Project.class, PsiFile.class, Document.class, long.class);
                collectFocusedContextMethod = javaCollectorClass.getMethod(
                    "collectFocusedContext",
                    JsonObject.class, Editor.class, Project.class, PsiFile.class, long.class);
            } catch (Exception e) {
                LOG.warn("Failed to load JavaContextCollector: " + e.getMessage());
            }
        }

        if (PYTHON_PLUGIN_AVAILABLE) {
            try {
                Class<?> pythonCollectorClass = Class.forName(
                    "com.github.claudecodegui.handler.context.PythonContextCollector");
                collectPythonContextMethod = pythonCollectorClass.getMethod(
                    "collectPythonContext",
                    JsonObject.class, Editor.class, Project.class, PsiFile.class, Document.class, long.class);
            } catch (Exception e) {
                LOG.warn("Failed to load PythonContextCollector: " + e.getMessage());
            }
        }
    }

    private static boolean isJavaPluginAvailable() {
        try {
            Class.forName("com.intellij.psi.PsiJavaFile");
            LOG.info("Java plugin detected - full context collection enabled");
            return true;
        } catch (ClassNotFoundException e) {
            LOG.info("Java plugin not available - running in platform-compatible mode (PyCharm/WebStorm)");
            return false;
        }
    }

    private static boolean isPythonPluginAvailable() {
        try {
            Class.forName("com.jetbrains.python.psi.PyFile");
            LOG.info("Python plugin detected - Python context collection enabled");
            return true;
        } catch (ClassNotFoundException e) {
            return false;
        }
    }

    // Constants for context collection limits
    private static final int CODE_WINDOW_LINES_RANGE = 40;
    private static final int HIGHLIGHT_LINES_RANGE = 10;
    private static final int INJECTION_SEARCH_RANGE = 500;

    private static final Set<String> IGNORED_DIRS = new HashSet<>(List.of(
        "node_modules", "build", "out", "target", "vendor", ".gradle", ".idea", ".git", ".vh", "dist", "bin"
    ));

    /**
     * Collect semantic context for the active editor.
     *
     * <p>Resolve-heavy PSI work can stall for tens of seconds on large projects, so
     * {@code deadlineNanos} (a monotonic {@link System#nanoTime()} timestamp) bounds
     * every section: once it passes, remaining sections are skipped and partial data is
     * returned.
     *
     * @param editor        active text editor
     * @param project       current project
     * @param deadlineNanos monotonic {@link System#nanoTime()} deadline
     * @return collected semantic context fields
     */
    public @NotNull JsonObject collectSemanticContext(@NotNull Editor editor, @NotNull Project project,
                                                      long deadlineNanos) {
        JsonObject semanticData = new JsonObject();
        try {
            Document document = editor.getDocument();
            // Queueing or a write-action retry may already have consumed the PSI budget.
            if (!isDeadlineExceeded(deadlineNanos)) {
                PsiFile psiFile = PsiDocumentManager.getInstance(project).getPsiFile(document);
                if (psiFile != null && this.collectSemanticSections(semanticData, editor, project, psiFile, document, deadlineNanos)) {
                    return semanticData;
                }
            }
            semanticData.add("currentWindow", getCodeWindow(editor, document));

        } catch (Throwable t) {
            rethrowIfCanceled(t);
            LOG.warn("Critical failure in collectSemanticContext: " + t.getMessage(), t);
        }
        return semanticData;
    }

    private boolean collectSemanticSections(JsonObject semanticData, Editor editor, Project project, PsiFile psiFile,
                                            Document document, long deadlineNanos) {
        int offset = editor.getCaretModel().getOffset();

        // 1-6. Java-specific context (scope, references, class info, method calls, imports, package)
        if (JAVA_PLUGIN_AVAILABLE && collectJavaContextMethod != null) {
            try {
                collectJavaContextMethod.invoke(null, semanticData, editor, project, psiFile, document, deadlineNanos);
            } catch (Throwable t) {
                rethrowIfCanceled(t);
                LOG.debug("Failed to collect Java context: " + t.getMessage());
            }
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // Python-specific context
        if (PYTHON_PLUGIN_AVAILABLE && collectPythonContextMethod != null) {
            try {
                if (isPythonFile(psiFile)) {
                    collectPythonContextMethod.invoke(null, semanticData, editor, project, psiFile, document, deadlineNanos);
                }
            } catch (Throwable t) {
                rethrowIfCanceled(t);
                LOG.debug("Failed to collect Python context: " + t.getMessage());
            }
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // 7. Comments (platform-independent)
        try {
            JsonObject comments = this.getNearbyComments(psiFile, offset, deadlineNanos);
            if (comments.size() > 0) {
                semanticData.add("comments", comments);
            }
        } catch (Throwable t) {
            rethrowIfCanceled(t);
            LOG.debug("Failed to collect comments: " + t.getMessage());
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // 8. Highlight Information (platform-independent)
        try {
            JsonArray highlights = this.getHighlightInfo(editor, document, deadlineNanos);
            if (highlights.size() > 0) {
                semanticData.add("highlights", highlights);
            }
        } catch (Throwable t) {
            rethrowIfCanceled(t);
            LOG.debug("Failed to collect highlights: " + t.getMessage());
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // 9. Injected Languages (platform-independent)
        try {
            JsonArray injected = this.getInjectedLanguages(psiFile, offset, project);
            if (injected.size() > 0) {
                semanticData.add("injectedLanguages", injected);
            }
        } catch (Throwable t) {
            rethrowIfCanceled(t);
            LOG.debug("Failed to collect injected languages: " + t.getMessage());
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // 10. Syntax Errors (platform-independent)
        try {
            JsonArray errors = this.getSyntaxErrors(psiFile, deadlineNanos);
            if (errors.size() > 0) {
                semanticData.add("errors", errors);
            }
        } catch (Throwable t) {
            rethrowIfCanceled(t);
            LOG.debug("Failed to collect syntax errors: " + t.getMessage());
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // 11. Quick Fixes (platform-independent)
        try {
            JsonArray quickFixes = this.getQuickFixes(editor, psiFile, project, deadlineNanos);
            if (quickFixes.size() > 0) {
                semanticData.add("quickFixes", quickFixes);
            }
        } catch (Throwable t) {
            rethrowIfCanceled(t);
            LOG.debug("Failed to collect quick fixes: " + t.getMessage());
        }

        if (shouldStop(deadlineNanos)) {
            return false;
        }

        // 12. Focused Context
        if (JAVA_PLUGIN_AVAILABLE && collectFocusedContextMethod != null) {
            try {
                Object result = collectFocusedContextMethod.invoke(null, semanticData, editor, project, psiFile, deadlineNanos);
                return Boolean.TRUE.equals(result) && semanticData.has("selectedFunctions");
            } catch (Throwable t) {
                rethrowIfCanceled(t);
                LOG.debug("Failed to collect Java focused context: " + t.getMessage());
            }
        }
        return false;
    }

    /**
     * Compute a monotonic {@link System#nanoTime()} deadline from a millisecond budget.
     *
     * @param budgetMillis budget duration in milliseconds
     * @return monotonic deadline timestamp in nanoseconds
     */
    public static long computeDeadlineNanos(long budgetMillis) {
        return System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(Math.max(0L, budgetMillis));
    }

    /**
     * Return whether the monotonic {@code deadlineNanos} timestamp has passed.
     *
     * @param deadlineNanos monotonic {@link System#nanoTime()} deadline
     * @return {@code true} if the deadline has been reached or exceeded
     */
    public static boolean isDeadlineExceeded(long deadlineNanos) {
        return System.nanoTime() - deadlineNanos >= 0L;
    }

    /**
     * Rethrow {@link ProcessCanceledException} directly or unwrapped from {@link InvocationTargetException}.
     * Non-blocking read actions rely on cancellation propagating instead of being logged or swallowed.
     *
     * @param throwable caught throwable to inspect
     */
    public static void rethrowIfCanceled(Throwable throwable) {
        if (throwable instanceof ProcessCanceledException) {
            throw (ProcessCanceledException) throwable;
        }
        if (throwable instanceof InvocationTargetException && throwable.getCause() instanceof ProcessCanceledException) {
            throw (ProcessCanceledException) throwable.getCause();
        }
    }

    static boolean shouldStop(long deadlineNanos) {
        ProgressManager.checkCanceled();
        return isDeadlineExceeded(deadlineNanos);
    }

    /** Read a local code window without resolving PSI. */
    public static JsonObject getCodeWindow(Editor editor, Document document) {
        JsonObject window = new JsonObject();
        try {
            int totalLines = document.getLineCount();
            if (totalLines <= 0) {
                return window;
            }
            int cursorLine = document.getLineNumber(editor.getCaretModel().getOffset());

            int startLine = Math.max(0, cursorLine - CODE_WINDOW_LINES_RANGE);
            int endLine = Math.min(totalLines - 1, cursorLine + CODE_WINDOW_LINES_RANGE);

            int startOffset = document.getLineStartOffset(startLine);
            int endOffset = document.getLineEndOffset(endLine);

            String content = document.getText(new TextRange(startOffset, endOffset));

            window.addProperty("startLine", startLine + 1);
            window.addProperty("endLine", endLine + 1);
            window.addProperty("content", content);

        } catch (Exception e) {
            rethrowIfCanceled(e);
            LOG.warn("Failed to get code window: " + e.getMessage());
        }
        return window;
    }

    private boolean isPythonFile(PsiFile psiFile) {
        try {
            return Class.forName("com.jetbrains.python.psi.PyFile").isInstance(psiFile);
        } catch (ClassNotFoundException e) {
            return false;
        }
    }

    private JsonObject getNearbyComments(PsiFile psiFile, int offset, long deadlineNanos) {
        JsonObject comments = new JsonObject();
        Document document = PsiDocumentManager.getInstance(psiFile.getProject()).getDocument(psiFile);
        if (document == null) { return comments; }

        int currentLine = document.getLineNumber(offset);
        int searchRange = 5;
        int startLine = Math.max(0, currentLine - searchRange);
        int endLine = Math.min(document.getLineCount() - 1, currentLine + searchRange);

        JsonArray before = new JsonArray();
        JsonArray after = new JsonArray();

        for (int line = startLine; line <= endLine; line++) {
            int lineStart = document.getLineStartOffset(line);
            int lineEnd = document.getLineEndOffset(line);

            PsiElement elem = psiFile.findElementAt(lineStart);
            while (elem != null && elem.getTextRange().getStartOffset() < lineEnd) {
                if (shouldStop(deadlineNanos)) { break; }
                if (elem instanceof PsiComment) {
                    JsonObject c = new JsonObject();
                    c.addProperty("line", line + 1);
                    c.addProperty("text", elem.getText().trim());
                    if (line < currentLine) { before.add(c); }
                    else if (line > currentLine) { after.add(c); }
                }
                elem = PsiTreeUtil.nextVisibleLeaf(elem);
            }
        }

        if (before.size() > 0) { comments.add("before", before); }
        if (after.size() > 0) { comments.add("after", after); }

        return comments;
    }

    private JsonArray getHighlightInfo(Editor editor, Document document, long deadlineNanos) {
        JsonArray highlights = new JsonArray();
        try {
            int offset = editor.getCaretModel().getOffset();
            Project project = editor.getProject();
            if (project == null) { return highlights; }

            // Use public API: DocumentMarkupModel instead of internal DaemonCodeAnalyzerImpl
            MarkupModelEx markupModel = (MarkupModelEx) DocumentMarkupModel.forDocument(document, project, false);
            if (markupModel == null) { return highlights; }

            int cursorLine = document.getLineNumber(offset);
            int startLine = Math.max(0, cursorLine - HIGHLIGHT_LINES_RANGE);
            int endLine = Math.min(document.getLineCount() - 1, cursorLine + HIGHLIGHT_LINES_RANGE);

            int searchStart = document.getLineStartOffset(startLine);
            int searchEnd = document.getLineEndOffset(endLine);

            // Iterate through all highlighters and extract HighlightInfo
            for (RangeHighlighter highlighter : markupModel.getAllHighlighters()) {
                if (shouldStop(deadlineNanos)) { break; }
                if (highlighter.getStartOffset() >= searchEnd || highlighter.getEndOffset() <= searchStart) {
                    continue;
                }

                // Extract HighlightInfo from the highlighter's error stripe tooltip
                HighlightInfo info = HighlightInfo.fromRangeHighlighter(highlighter);
                if (info == null) { continue; }

                String description = info.getDescription();
                String severityName = info.getSeverity().getName();

                // Filter out generic INFO highlights
                if ("INFO".equals(severityName) && (description == null || description.isEmpty() || "Editor highlight".equals(description))) {
                    continue;
                }

                // Skip highlights below INFORMATION severity threshold
                if (info.getSeverity().compareTo(HighlightSeverity.INFORMATION) < 0) {
                    continue;
                }

                JsonObject h = new JsonObject();
                int line = document.getLineNumber(info.getStartOffset()) + 1;
                h.addProperty("line", line);
                h.addProperty("severity", severityName);
                h.addProperty("description", description != null ? description : "highlighted element");
                if (info.getToolTip() != null) {
                    h.addProperty("toolTip", info.getToolTip());
                }
                highlights.add(h);
            }
        } catch (Exception e) {
            rethrowIfCanceled(e);
            LOG.warn("Failed to get rich highlight info: " + e.getMessage());
        }
        return highlights;
    }

    private JsonArray getInjectedLanguages(PsiFile psiFile, int offset, Project project) {
        JsonArray injected = new JsonArray();
        try {
            InjectedLanguageManager manager = InjectedLanguageManager.getInstance(project);
            Document document = PsiDocumentManager.getInstance(project).getDocument(psiFile);
            if (document == null) { return injected; }

            int start = Math.max(0, offset - INJECTION_SEARCH_RANGE);
            int end = Math.min(psiFile.getTextLength(), offset + INJECTION_SEARCH_RANGE);

            manager.enumerateEx(psiFile, psiFile, false, (injectedFile, places) -> {
                boolean inRange = false;
                for (PsiLanguageInjectionHost.Shred shred : places) {
                    TextRange hostRange = shred.getHost().getTextRange();
                    if (hostRange.getStartOffset() < end && hostRange.getEndOffset() > start) {
                        inRange = true;
                        break;
                    }
                }

                if (inRange) {
                    JsonObject info = new JsonObject();
                    info.addProperty("language", injectedFile.getLanguage().getID());
                    info.addProperty("content", injectedFile.getText());

                    if (!places.isEmpty()) {
                        PsiElement host = places.get(0).getHost();
                        int line = document.getLineNumber(host.getTextRange().getStartOffset()) + 1;
                        info.addProperty("hostLine", line);
                        info.addProperty("hostLanguage", psiFile.getLanguage().getID());
                    }

                    injected.add(info);
                }
            });

        } catch (Exception e) {
            rethrowIfCanceled(e);
            LOG.warn("Failed to get injected languages: " + e.getMessage());
        }
        return injected;
    }

    private JsonArray getSyntaxErrors(PsiFile psiFile, long deadlineNanos) {
        JsonArray errors = new JsonArray();
        try {
            Document document = PsiDocumentManager.getInstance(psiFile.getProject()).getDocument(psiFile);
            if (document == null) { return errors; }

            PsiTreeUtil.processElements(psiFile, element -> {
                if (shouldStop(deadlineNanos)) { return false; }
                if (!(element instanceof PsiErrorElement error)) { return true; }
                JsonObject err = new JsonObject();
                int line = document.getLineNumber(error.getTextRange().getStartOffset()) + 1;
                err.addProperty("line", line);
                err.addProperty("message", error.getErrorDescription());
                errors.add(err);
                return true;
            });
        } catch (Exception e) {
            rethrowIfCanceled(e);
            LOG.warn("Failed to get syntax errors: " + e.getMessage());
        }
        return errors;
    }

    private JsonArray getQuickFixes(Editor editor, PsiFile psiFile, Project project, long deadlineNanos) {
        JsonArray quickFixes = new JsonArray();
        try {
            Document document = editor.getDocument();
            int cursorOffset = editor.getCaretModel().getOffset();

            // Use public API: DocumentMarkupModel instead of internal DaemonCodeAnalyzerImpl
            MarkupModelEx markupModel = (MarkupModelEx) DocumentMarkupModel.forDocument(document, project, false);
            if (markupModel == null) { return quickFixes; }

            Set<String> addedFixes = new HashSet<>();

            // Collect quick fixes from HighlightInfo
            for (RangeHighlighter highlighter : markupModel.getAllHighlighters()) {
                ProgressManager.checkCanceled();
                if (isDeadlineExceeded(deadlineNanos)) {
                    return quickFixes;
                }
                if (highlighter.getStartOffset() > cursorOffset || highlighter.getEndOffset() < cursorOffset) {
                    continue;
                }

                HighlightInfo info = HighlightInfo.fromRangeHighlighter(highlighter);
                if (info == null) { continue; }

                // Use public API: findRegisteredQuickFix instead of deprecated quickFixActionRanges
                info.findRegisteredQuickFix((descriptor, range) -> {
                    if (descriptor != null && descriptor.getAction() != null) {
                        IntentionAction action = descriptor.getAction();
                        String fixKey = action.getText() + "|" + action.getFamilyName();

                        if (!addedFixes.contains(fixKey)) {
                            addedFixes.add(fixKey);
                            JsonObject fix = new JsonObject();
                            fix.addProperty("name", action.getText());
                            fix.addProperty("family", action.getFamilyName());
                            if (info.getDescription() != null) {
                                fix.addProperty("problem", info.getDescription());
                            }
                            quickFixes.add(fix);
                        }
                    }
                    return null; // Continue iteration
                });
            }

            // Also include available intention actions at cursor position
            PsiElement elementAtCursor = psiFile.findElementAt(cursorOffset);
            if (elementAtCursor != null && !isDeadlineExceeded(deadlineNanos)) {
                List<IntentionAction> availableIntentions = IntentionManager.getInstance().getAvailableIntentions();
                for (IntentionAction intention : availableIntentions) {
                    ProgressManager.checkCanceled();
                    if (isDeadlineExceeded(deadlineNanos)) {
                        break;
                    }
                    try {
                        if (intention.isAvailable(project, editor, psiFile)) {
                            String fixKey = intention.getText() + "|" + intention.getFamilyName();
                            if (!addedFixes.contains(fixKey)) {
                                addedFixes.add(fixKey);
                                JsonObject fix = new JsonObject();
                                fix.addProperty("name", intention.getText());
                                fix.addProperty("family", intention.getFamilyName());
                                fix.addProperty("type", "intention");
                                quickFixes.add(fix);
                            }
                        }
                    } catch (Exception e) {
                        rethrowIfCanceled(e);
                        // Some intentions may throw exceptions during availability check
                    }
                }
            }

        } catch (Exception e) {
            rethrowIfCanceled(e);
            LOG.warn("Failed to get quick fixes: " + e.getMessage());
        }
        return quickFixes;
    }
}
