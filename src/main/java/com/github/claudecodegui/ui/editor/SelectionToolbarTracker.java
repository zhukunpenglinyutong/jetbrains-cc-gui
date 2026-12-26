package com.github.claudecodegui.ui.editor;

import com.github.claudecodegui.action.editor.EditorSelectionSnapshot;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.event.VisibleAreaEvent;
import org.jetbrains.annotations.Nullable;

import java.awt.event.FocusAdapter;
import java.awt.event.FocusEvent;

/** One editor owns the drag, pending request or visible toolbar. All mutations run on the EDT. */
final class SelectionToolbarTracker extends FocusAdapter {
    private final Runnable dismiss;
    private @Nullable Editor owner;
    private volatile @Nullable EditorSelectionSnapshot selection;

    SelectionToolbarTracker(Runnable dismiss) {
        this.dismiss = dismiss;
    }

    @Nullable EditorSelectionSnapshot selection() {
        return selection;
    }

    void beginDrag(Editor editor) {
        clear();
        watch(editor);
    }

    boolean isDragging(Editor editor) {
        return owner == editor && selection == null;
    }

    /** Replacing a range immediately dismisses its buttons, even during keyboard debounce. */
    @Nullable EditorSelectionSnapshot replace(Editor editor) {
        if (!editor.getContentComponent().isFocusOwner()) {
            clearFor(editor);
            return null;
        }
        clear();
        EditorSelectionSnapshot next = EditorSelectionSnapshot.capture(editor);
        if (next != null) {
            watch(editor);
            selection = next;
        }
        return next;
    }

    private void watch(Editor editor) {
        owner = editor;
        editor.getContentComponent().addFocusListener(this);
    }

    @Override
    public void focusLost(FocusEvent event) {
        if (owner != null && event.getComponent() == owner.getContentComponent()) {
            clear();
        }
    }

    void visibleAreaChanged(VisibleAreaEvent event) {
        // Autoscrolling during a drag must not interrupt selection.
        if (selection != null && !event.getNewRectangle().equals(event.getOldRectangle())) {
            clearFor(event.getEditor());
        }
    }

    void documentChanged(Document document, EditorSelectionSnapshot request) {
        if (request.document() == document && selection == request) {
            clear();
        }
    }

    void clearFor(Editor editor) {
        if (owner == editor) {
            clear();
        }
    }

    void clear() {
        if (owner != null) {
            owner.getContentComponent().removeFocusListener(this);
            owner = null;
            selection = null;
            dismiss.run();
        }
    }
}
