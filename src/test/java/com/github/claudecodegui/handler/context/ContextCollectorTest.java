package com.github.claudecodegui.handler.context;

import com.google.gson.JsonObject;
import com.intellij.openapi.editor.CaretModel;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.progress.ProcessCanceledException;
import com.intellij.openapi.project.Project;
import com.intellij.psi.PsiFile;
import org.junit.Test;

import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

/**
 * Regression tests for {@link ContextCollector} deadline and cancellation helpers.
 */
public class ContextCollectorTest {

    /** An expired read still provides local text without accessing PSI services. */
    @Test
    public void expiredScanFallsBackToDocumentWithoutPsi() {
        Document document = (Document) Proxy.newProxyInstance(Document.class.getClassLoader(),
                new Class<?>[]{Document.class}, (proxy, method, args) -> switch (method.getName()) {
                    case "getLineCount" -> 1;
                    case "getLineNumber", "getLineStartOffset" -> 0;
                    case "getLineEndOffset" -> 4;
                    case "getText" -> "code";
                    default -> throw new AssertionError(method);
                });
        CaretModel caret = (CaretModel) Proxy.newProxyInstance(CaretModel.class.getClassLoader(),
                new Class<?>[]{CaretModel.class}, (proxy, method, args) -> 0);
        Editor editor = (Editor) Proxy.newProxyInstance(Editor.class.getClassLoader(),
                new Class<?>[]{Editor.class}, (proxy, method, args) -> switch (method.getName()) {
                    case "getDocument" -> document;
                    case "getCaretModel" -> caret;
                    default -> throw new AssertionError(method);
                });
        Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(),
                new Class<?>[]{Project.class}, (proxy, method, args) -> { throw new AssertionError(method); });
        JsonObject result = new ContextCollector().collectSemanticContext(editor, project, ContextCollector.computeDeadlineNanos(0L));
        assertEquals("code", result.getAsJsonObject("currentWindow").get("content").getAsString());
    }

    @Test
    public void expiredWorkspaceScanSkipsProjectServices() {
        Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(),
                new Class<?>[]{Project.class}, (proxy, method, args) -> { throw new AssertionError(method); });
        assertEquals(0, WorkspaceContextCollector.collectWorkspaceContext(
                project, ContextCollector.computeDeadlineNanos(0L)).size());
    }

    /** Checks monotonic deadline boundaries. */
    @Test
    public void computeDeadlineNanosAndIsDeadlineExceededRespectBudget() {
        long expired = ContextCollector.computeDeadlineNanos(0L);
        assertTrue(ContextCollector.isDeadlineExceeded(expired));

        long future = ContextCollector.computeDeadlineNanos(60_000L);
        assertFalse(ContextCollector.isDeadlineExceeded(future));
    }

    /** Checks cancellation identity across reflection. */
    @Test
    public void rethrowIfCanceledPropagatesDirectAndWrappedProcessCanceledException() {
        ProcessCanceledException direct = new ProcessCanceledException();
        try {
            ContextCollector.rethrowIfCanceled(direct);
            fail("Expected ProcessCanceledException to be rethrown");
        } catch (ProcessCanceledException actual) {
            assertSame(direct, actual);
        }

        InvocationTargetException wrapped = new InvocationTargetException(direct);
        try {
            ContextCollector.rethrowIfCanceled(wrapped);
            fail("Expected wrapped ProcessCanceledException to be rethrown");
        } catch (ProcessCanceledException actual) {
            assertSame(direct, actual);
        }

        ContextCollector.rethrowIfCanceled(new IllegalStateException("ordinary failure"));
        ContextCollector.rethrowIfCanceled(new InvocationTargetException(new IllegalStateException("wrapped")));
    }

    /** Checks optional Java plugin entry points. */
    @Test
    public void javaContextCollectorReflectionSignaturesMatchContextCollector() throws Exception {
        Class<?> javaCollectorClass = Class.forName(
                "com.github.claudecodegui.handler.context.JavaContextCollector");

        Method collectJava = javaCollectorClass.getMethod(
                "collectJavaContext",
                JsonObject.class, Editor.class, Project.class, PsiFile.class, Document.class, long.class);
        Method collectFocused = javaCollectorClass.getMethod(
                "collectFocusedContext",
                JsonObject.class, Editor.class, Project.class, PsiFile.class, long.class);

        assertNotNull(collectJava);
        assertNotNull(collectFocused);
    }
}
