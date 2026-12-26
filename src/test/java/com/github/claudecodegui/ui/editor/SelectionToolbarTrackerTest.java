package com.github.claudecodegui.ui.editor;

import com.github.claudecodegui.action.editor.EditorSelectionSnapshot;
import com.intellij.openapi.editor.CaretModel;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.SelectionModel;
import com.intellij.openapi.editor.event.VisibleAreaEvent;
import org.junit.Assert;
import org.junit.Test;

import javax.swing.JPanel;
import java.awt.Rectangle;
import java.awt.event.FocusEvent;
import java.lang.reflect.InvocationHandler;
import java.lang.reflect.Proxy;
import java.util.concurrent.atomic.AtomicInteger;

public class SelectionToolbarTrackerTest {
    private final AtomicInteger dismissals = new AtomicInteger();
    private final SelectionToolbarTracker tracker = new SelectionToolbarTracker(dismissals::incrementAndGet);
    private final Fixture pane = new Fixture();

    @Test
    public void scrollingOrEditingCancelsPendingRequestBeforePopupExists() {
        EditorSelectionSnapshot first = tracker.replace(pane.editor);
        Assert.assertNotNull(first);
        tracker.visibleAreaChanged(scroll(pane.editor));
        Assert.assertNull(tracker.selection());
        EditorSelectionSnapshot second = tracker.replace(pane.editor);
        tracker.documentChanged(pane.document, first);
        Assert.assertSame("A deferred event must not cancel a newer request", second, tracker.selection());
        tracker.documentChanged(pane.document, second);
        Assert.assertNull(tracker.selection());
        Assert.assertEquals(2, dismissals.get());
    }

    @Test
    public void ignoresOtherSplitPaneAndRemovesFocusListenerOnBlur() {
        Fixture other = new Fixture();
        other.focused = false;
        int before = pane.component.getFocusListeners().length;
        EditorSelectionSnapshot current = tracker.replace(pane.editor);
        Assert.assertNull(tracker.replace(other.editor));
        tracker.visibleAreaChanged(scroll(other.editor));
        tracker.clearFor(other.editor);
        Assert.assertSame(current, tracker.selection());
        Assert.assertEquals(before + 1, pane.component.getFocusListeners().length);
        tracker.focusLost(new FocusEvent(pane.component, FocusEvent.FOCUS_LOST));
        Assert.assertNull(tracker.selection());
        Assert.assertEquals(before, pane.component.getFocusListeners().length);
        Assert.assertEquals(1, dismissals.get());
    }

    @Test
    public void changingRangesDismissesOldButtonsAndInvalidatesStaleSubmissions() {
        EditorSelectionSnapshot first = tracker.replace(pane.editor);
        pane.start = 4;
        pane.end = 7;
        EditorSelectionSnapshot second = tracker.replace(pane.editor);
        Assert.assertEquals(1, dismissals.get());
        Assert.assertFalse(first.isCurrent());
        Assert.assertTrue(second.isCurrent());
        pane.stamp++;
        Assert.assertFalse(second.isCurrent());
        EditorSelectionSnapshot third = tracker.replace(pane.editor);
        pane.end = pane.start;
        Assert.assertFalse(third.isCurrent());
        Assert.assertNull(tracker.replace(pane.editor));
        Assert.assertEquals(3, dismissals.get());
    }

    @Test
    public void rejectsMultiCaretColumnAndDisposedEditors() {
        EditorSelectionSnapshot original = tracker.replace(pane.editor);
        pane.carets = 2;
        Assert.assertFalse(original.isCurrent());
        Assert.assertNull(tracker.replace(pane.editor));
        pane.carets = 1;
        pane.column = true;
        Assert.assertFalse(original.isCurrent());
        Assert.assertNull(tracker.replace(pane.editor));
        pane.column = false;
        pane.disposed = true;
        Assert.assertFalse(original.isCurrent());
        Assert.assertNull(EditorSelectionSnapshot.capture(pane.editor));
    }

    @Test
    public void autoscrollDoesNotInterruptDragAndDebounceDoesNotReadText() {
        tracker.beginDrag(pane.editor);
        tracker.visibleAreaChanged(scroll(pane.editor));
        Assert.assertTrue(tracker.isDragging(pane.editor));
        for (int i = 0; i < 100; i++) {
            pane.end = 1 + i % 3;
            tracker.replace(pane.editor);
        }
        Assert.assertEquals(0, pane.textReads);
        Assert.assertTrue(tracker.selection().hasCode());
        Assert.assertEquals(1, pane.textReads);
        tracker.clear();
        tracker.clear();
        Assert.assertFalse(tracker.isDragging(pane.editor));
        Assert.assertNull(tracker.selection());
    }

    @Test
    public void checksOnlySelectedCharactersAndSkipsUnicodeWhitespace() {
        pane.text = "a\t\n \u3000b";
        pane.start = 1;
        pane.end = 5;
        Assert.assertFalse(tracker.replace(pane.editor).hasCode());
        pane.end = 6;
        Assert.assertTrue(tracker.replace(pane.editor).hasCode());
        pane.end = 1;
        Assert.assertNull(tracker.replace(pane.editor));
    }

    private static VisibleAreaEvent scroll(Editor editor) {
        return new VisibleAreaEvent(editor, new Rectangle(0, 0, 600, 300), new Rectangle(0, 400, 600, 300));
    }

    private static final class Fixture {
        String text = "AAA\nBBB";
        int start;
        int end = 3;
        int carets = 1;
        int textReads;
        long stamp;
        boolean column;
        boolean disposed;
        boolean focused = true;
        final JPanel component = new JPanel() {
            @Override
            public boolean isFocusOwner() {
                return focused;
            }
        };
        final Document document = proxy(Document.class, (p, method, args) -> switch (method.getName()) {
            case "getModificationStamp" -> stamp;
            case "getCharsSequence" -> {
                textReads++;
                yield text;
            }
            default -> throw new AssertionError(method);
        });
        final CaretModel caret = proxy(CaretModel.class, (p, method, args) -> switch (method.getName()) {
            case "getCaretCount" -> carets;
            default -> throw new AssertionError(method);
        });
        final SelectionModel selection = proxy(SelectionModel.class, (p, method, args) -> switch (method.getName()) {
            case "hasSelection" -> end > start;
            case "getSelectionStart" -> start;
            case "getSelectionEnd" -> end;
            default -> throw new AssertionError(method);
        });
        final Editor editor = proxy(Editor.class, (p, method, args) -> switch (method.getName()) {
            case "getSelectionModel" -> selection;
            case "getDocument" -> document;
            case "getCaretModel" -> caret;
            case "getContentComponent" -> component;
            case "isColumnMode" -> column;
            case "isDisposed" -> disposed;
            default -> throw new AssertionError(method);
        });

        private static <T> T proxy(Class<T> type, InvocationHandler handler) {
            return type.cast(Proxy.newProxyInstance(type.getClassLoader(), new Class<?>[]{type}, handler));
        }
    }
}
