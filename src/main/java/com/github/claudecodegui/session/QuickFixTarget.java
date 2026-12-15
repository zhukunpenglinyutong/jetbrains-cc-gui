package com.github.claudecodegui.session;

import com.intellij.openapi.editor.Editor;
import com.intellij.openapi.editor.SelectionModel;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.vfs.VirtualFile;

/** The editor range that requested a Quick Fix, captured before the chat window starts loading. */
public record QuickFixTarget(Editor editor, String path, long stamp, int start, int end, int caret) {
    /** Capture identity and offsets only. Read source text after the context and ignore checks. */
    public static QuickFixTarget capture(Editor editor) {
        VirtualFile file = FileDocumentManager.getInstance().getFile(editor.getDocument());
        SelectionModel selection = editor.getSelectionModel();
        return new QuickFixTarget(editor, file == null ? null : file.getPath(), editor.getDocument().getModificationStamp(),
                selection.getSelectionStart(), selection.getSelectionEnd(), editor.getCaretModel().getOffset());
    }

    /** Never use another tab, a renamed document or a different range for this request. */
    public boolean isCurrent() {
        if (editor.isDisposed()) {
            return false;
        }
        VirtualFile file = FileDocumentManager.getInstance().getFile(editor.getDocument());
        return file != null && matches(editor, file.getPath());
    }

    boolean matches(Editor candidate, String currentPath) {
        if (candidate != editor || path == null || !path.equals(currentPath) || editor.isDisposed()
                || stamp != editor.getDocument().getModificationStamp()) {
            return false;
        }
        SelectionModel selection = editor.getSelectionModel();
        return start == selection.getSelectionStart() && end == selection.getSelectionEnd()
                && caret == editor.getCaretModel().getOffset();
    }
}
