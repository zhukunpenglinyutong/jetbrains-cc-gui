package com.github.claudecodegui.session;

import com.github.claudecodegui.util.EditorFileUtils;
import com.google.gson.JsonObject;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.SelectionModel;
import com.intellij.openapi.progress.ProcessCanceledException;
import com.intellij.openapi.project.Project;
import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;

/**
 * Regression tests for {@link EditorContextCollector} lifecycle and guard paths.
 */
public class EditorContextCollectorTest {

    /** Selection lookup must not consult the currently focused project tab on retry. */
    @Test
    public void readsSelectionFromCapturedEditor() {
        SelectionModel selection = (SelectionModel) Proxy.newProxyInstance(SelectionModel.class.getClassLoader(),
                new Class<?>[]{SelectionModel.class}, (proxy, method, args) -> switch (method.getName()) {
                    case "hasSelection" -> true;
                    case "getSelectedText" -> "captured";
                    case "getSelectionStart" -> 10;
                    case "getSelectionEnd" -> 18;
                    default -> throw new AssertionError(method);
                });
        Document document = (Document) Proxy.newProxyInstance(Document.class.getClassLoader(),
                new Class<?>[]{Document.class}, (proxy, method, args) -> (int) args[0] == 10 ? 2 : 3);
        Editor editor = (Editor) Proxy.newProxyInstance(Editor.class.getClassLoader(),
                new Class<?>[]{Editor.class}, (proxy, method, args) -> switch (method.getName()) {
                    case "getSelectionModel" -> selection;
                    case "getDocument" -> document;
                    default -> throw new AssertionError(method);
                });
        assertEquals(java.util.Map.of("startLine", 3, "endLine", 4, "selectedText", "captured"),
                EditorFileUtils.getEditorSelection(editor));
    }

    /** A cancelled read must be retried by the platform. */
    @Test(expected = ProcessCanceledException.class)
    public void selectionReadPropagatesCancellation() {
        Editor editor = (Editor) Proxy.newProxyInstance(Editor.class.getClassLoader(),
                new Class<?>[]{Editor.class}, (proxy, method, args) -> { throw new ProcessCanceledException(); });
        EditorFileUtils.getEditorSelection(editor);
    }

    /** Checks that disabling editor context skips collection. */
    @Test
    public void collectContextReturnsEmptyWhenAutoOpenFileDisabled() throws Exception {
        EditorContextCollector collector = new EditorContextCollector(null);
        collector.setAutoOpenFileEnabled(false);

        JsonObject result = collector.collectContext().get(2, TimeUnit.SECONDS);
        assertEquals(0, result.size());
    }

    /** Checks collection without an open project. */
    @Test
    public void collectContextReturnsEmptyWhenProjectIsNull() throws Exception {
        EditorContextCollector collector = new EditorContextCollector(null);

        JsonObject result = collector.collectContext().get(2, TimeUnit.SECONDS);
        assertEquals(0, result.size());
    }

    /** Checks collection during project disposal. */
    @Test
    public void collectContextReturnsEmptyWhenProjectIsDisposed() throws Exception {
        Project disposedProject = (Project) Proxy.newProxyInstance(
                Project.class.getClassLoader(),
                new Class<?>[]{Project.class},
                (proxy, method, args) -> {
                    if ("isDisposed".equals(method.getName())) {
                        return true;
                    }
                    return null;
                }
        );
        EditorContextCollector collector = new EditorContextCollector(disposedProject);

        JsonObject result = collector.collectContext().get(2, TimeUnit.SECONDS);
        assertEquals(0, result.size());
    }
}
