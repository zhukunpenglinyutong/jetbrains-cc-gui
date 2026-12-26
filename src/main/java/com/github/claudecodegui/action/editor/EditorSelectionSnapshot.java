package com.github.claudecodegui.action.editor;

import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.SelectionModel;
import org.jetbrains.annotations.NotNull;
import org.jetbrains.annotations.Nullable;

/** Identifies a single selection across UI callbacks without copying the selected text. */
public record EditorSelectionSnapshot(@NotNull Editor editor, @NotNull Document document, long stamp, int start, int end) {

    public static @Nullable EditorSelectionSnapshot capture(@NotNull Editor editor) {
        if (!supportsSelection(editor)) {
            return null;
        }
        SelectionModel model = editor.getSelectionModel();
        if (!model.hasSelection()) {
            return null;
        }
        int start = model.getSelectionStart();
        int end = model.getSelectionEnd();
        if (start >= end) {
            return null;
        }
        Document document = editor.getDocument();
        return new EditorSelectionSnapshot(editor, document, document.getModificationStamp(), start, end);
    }

    private static boolean supportsSelection(Editor editor) {
        return !editor.isDisposed() && !editor.isColumnMode() && editor.getCaretModel().getCaretCount() == 1;
    }

    public boolean isCurrent() {
        if (!supportsSelection(editor) || editor.getDocument() != document || document.getModificationStamp() != stamp) {
            return false;
        }
        SelectionModel model = editor.getSelectionModel();
        return model.hasSelection() && model.getSelectionStart() == start && model.getSelectionEnd() == end;
    }

    /** Read only after the selection has settled, stopping at the first non-whitespace character. */
    public boolean hasCode() {
        return hasCode(document, start, end);
    }

    static boolean hasCode(Document document, int start, int end) {
        CharSequence text = document.getCharsSequence();
        for (int i = start; i < end; i++) {
            if (!Character.isWhitespace(text.charAt(i))) {
                return true;
            }
        }
        return false;
    }
}
