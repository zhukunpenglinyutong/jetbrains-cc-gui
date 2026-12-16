package com.github.claudecodegui.session;

import com.intellij.mock.MockApplication;
import com.intellij.mock.MockFileDocumentManagerImpl;
import com.intellij.openapi.Disposable;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.SelectionModel;
import com.intellij.openapi.editor.impl.DocumentImpl;
import com.intellij.openapi.extensions.ExtensionPoint;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.progress.ProgressManager;
import com.intellij.openapi.progress.impl.CoreProgressManager;
import com.intellij.openapi.util.Disposer;
import com.intellij.testFramework.LightVirtualFile;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.lang.reflect.Proxy;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/** Real documents and range markers: the target follows its text, not the caret. */
public class QuickFixTargetTest {
    private static final String SOURCE = "int code = 1;\nint other = 2;\n";

    private Disposable root;
    private Application previous;
    private Document document;
    private Editor editor;
    private int selectionStart = 4;
    private int selectionEnd = 8;

    @Before
    public void bootApplication() {
        root = Disposer.newDisposable();
        previous = ApplicationManager.getApplication();
        MockApplication application = new MockApplication(root);
        ApplicationManager.setApplication(application);
        application.getExtensionArea().registerExtensionPoint("com.intellij.documentWriteAccessGuard",
                "com.intellij.openapi.editor.impl.DocumentWriteAccessGuard", ExtensionPoint.Kind.INTERFACE, true);
        application.registerService(ProgressManager.class, new CoreProgressManager());
        application.registerService(FileDocumentManager.class,
                new MockFileDocumentManagerImpl(null, text -> new DocumentImpl(text, true)));
        document = FileDocumentManager.getInstance().getDocument(new LightVirtualFile("Main.java", SOURCE));
        editor = editor(document);
    }

    @After
    public void disposeApplication() {
        ApplicationManager.setApplication(previous);
        Disposer.dispose(root);
    }

    @Test
    public void caretMovesAndEditsElsewhereKeepTheCapturedSelection() {
        QuickFixTarget target = QuickFixTarget.capture(editor);
        selectionStart = 20;
        selectionEnd = 20;
        document.insertString(0, "// header\n");

        assertTrue(target.isCurrent());
        assertEquals("code", target.selectionInfo().get("selectedText"));
        assertEquals(2, target.selectionInfo().get("startLine"));
        assertTrue(target.apply("name"));
        assertEquals("// header\nint name = 1;\nint other = 2;\n", text());
    }

    @Test
    public void editedTextAnotherEditorOrReleasedMarkerFailSafe() {
        QuickFixTarget target = QuickFixTarget.capture(editor);
        assertFalse(target.matches(editor(document), target.path()));

        document.replaceString(5, 6, "O");
        assertFalse(target.isCurrent());
        assertFalse(target.apply("name"));
        assertEquals("int cOde = 1;\nint other = 2;\n", text());

        document.replaceString(5, 6, "o");
        assertTrue(target.isCurrent());
        target.dispose();
        assertFalse(target.isCurrent());
    }

    @Test
    public void wholeFileTargetRejectsTextAddedAtEitherEnd() {
        selectionStart = 0;
        selectionEnd = 0;
        QuickFixTarget appended = QuickFixTarget.capture(editor);
        QuickFixTarget prepended = QuickFixTarget.capture(editor);
        assertFalse(appended.selection());
        assertEquals(null, appended.selectionInfo());

        document.insertString(document.getTextLength(), "x");
        assertFalse(appended.isCurrent());
        document.deleteString(document.getTextLength() - 1, document.getTextLength());
        document.insertString(0, "x");
        assertFalse(prepended.isCurrent());
        document.deleteString(0, 1);

        QuickFixTarget whole = QuickFixTarget.capture(editor);
        selectionStart = 10;
        selectionEnd = 12;
        assertTrue(whole.apply("fixed\n"));
        assertEquals("fixed\n", text());
    }

    private String text() {
        return document.getCharsSequence().toString();
    }

    private Editor editor(Document target) {
        SelectionModel selection = stub(SelectionModel.class, name -> switch (name) {
            case "hasSelection" -> selectionStart != selectionEnd;
            case "getSelectionStart" -> selectionStart;
            case "getSelectionEnd" -> selectionEnd;
            default -> throw new AssertionError(name);
        });
        return stub(Editor.class, name -> switch (name) {
            case "isDisposed" -> false;
            case "getDocument" -> target;
            case "getSelectionModel" -> selection;
            default -> throw new AssertionError(name);
        });
    }

    private static <T> T stub(Class<T> type, java.util.function.Function<String, Object> handler) {
        return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type},
                (proxy, method, args) -> handler.apply(method.getName())));
    }
}
