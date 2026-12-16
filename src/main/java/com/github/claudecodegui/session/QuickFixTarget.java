package com.github.claudecodegui.session;

import com.intellij.openapi.editor.Document;
import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.RangeMarker;
import com.intellij.openapi.editor.SelectionModel;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.vfs.VirtualFile;

import java.util.Map;

/** The editor range that requested a Quick Fix, captured before the chat window starts loading. */
public record QuickFixTarget(Editor editor, String path, RangeMarker range, String text, boolean selection) {
    /** Track the selection, or the whole file without one, so caret moves and edits elsewhere keep the request. */
    public static QuickFixTarget capture(Editor editor) {
        VirtualFile file = FileDocumentManager.getInstance().getFile(editor.getDocument());
        return capture(editor, file == null ? null : file.getPath());
    }

    static QuickFixTarget capture(Editor editor, String path) {
        Document document = editor.getDocument();
        SelectionModel model = editor.getSelectionModel();
        boolean selection = model.hasSelection();
        RangeMarker range = selection ? document.createRangeMarker(model.getSelectionStart(), model.getSelectionEnd())
                : document.createRangeMarker(0, document.getTextLength());
        if (!selection) {
            // Text typed at either end of the file must invalidate a whole-file fix.
            range.setGreedyToLeft(true);
            range.setGreedyToRight(true);
        }
        return new QuickFixTarget(editor, path, range, textOf(range), selection);
    }

    /** Never use another tab, a renamed document or changed target text for this request. */
    public boolean isCurrent() {
        if (editor.isDisposed()) {
            return false;
        }
        VirtualFile file = FileDocumentManager.getInstance().getFile(editor.getDocument());
        return file != null && matches(editor, file.getPath());
    }

    boolean matches(Editor candidate, String currentPath) {
        return candidate == editor && path != null && path.equals(currentPath) && !editor.isDisposed()
                && range.isValid() && text.equals(textOf(range));
    }

    /** The captured selection for the prompt, or null for a whole-file fix or a blank selection. */
    Map<String, Object> selectionInfo() {
        if (!selection || text.isBlank()) {
            return null;
        }
        Document document = range.getDocument();
        return Map.of("startLine", document.getLineNumber(range.getStartOffset()) + 1,
                "endLine", document.getLineNumber(range.getEndOffset()) + 1, "selectedText", text);
    }

    /** Replace the captured text wherever edits elsewhere moved it. Call inside a write command. */
    public boolean apply(String replacement) {
        if (!isCurrent()) {
            return false;
        }
        range.getDocument().replaceString(range.getStartOffset(), range.getEndOffset(), replacement);
        return true;
    }

    /** Release the marker once the request can no longer be applied. */
    public void dispose() {
        range.dispose();
    }

    private static String textOf(RangeMarker range) {
        return range.getDocument().getCharsSequence().subSequence(range.getStartOffset(), range.getEndOffset()).toString();
    }
}
