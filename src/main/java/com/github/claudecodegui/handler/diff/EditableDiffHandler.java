package com.github.claudecodegui.handler.diff;

import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.util.ContentRebuildUtil;
import com.github.claudecodegui.util.FileChangeUndoPlan;
import com.github.claudecodegui.util.LineSeparatorUtil;
import com.github.claudecodegui.util.WslPathUtil;
import com.github.claudecodegui.handler.file.UndoFileHandler;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.diff.DiffContentFactory;
import com.intellij.diff.DiffManager;
import com.intellij.diff.requests.SimpleDiffRequest;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.application.WriteAction;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.command.WriteCommandAction;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.fileTypes.FileType;
import com.intellij.openapi.fileTypes.FileTypeManager;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VirtualFile;

import java.io.File;
import java.io.IOException;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.util.LinkedHashSet;
import java.util.Objects;
import java.util.StringJoiner;
import java.util.function.Consumer;

/**
 * Handles editable diff messages.
 */
public class EditableDiffHandler implements DiffActionHandler {

    private static final Logger LOG = Logger.getInstance(EditableDiffHandler.class);

    private final HandlerContext context;
    private final Gson gson;
    private final DiffBrowserBridge browserBridge;
    private final DiffFileOperations fileOperations;
    private final Consumer<JsonObject> undoSubmission;

    /** Creates an editable session diff handler. */
    public EditableDiffHandler(
            HandlerContext context,
            Gson gson,
            DiffBrowserBridge browserBridge,
            DiffFileOperations fileOperations
    ) {
        this(context, gson, browserBridge, fileOperations,
                request -> new UndoFileHandler(context).handle("undo_file_changes", request.toString()));
    }

    EditableDiffHandler(HandlerContext context, Gson gson, DiffBrowserBridge browserBridge,
                        DiffFileOperations fileOperations, Consumer<JsonObject> undoSubmission) {
        this.context = context;
        this.gson = gson;
        this.browserBridge = browserBridge;
        this.fileOperations = fileOperations;
        this.undoSubmission = undoSubmission;
    }

    private static final String[] TYPES = {"show_editable_diff"};

    /** Returns the editable diff request type. */
    @Override
    public String[] getSupportedTypes() {
        return TYPES;
    }

    /** Opens the recorded changes: writable ones inside the project, read-only ones outside it. */
    @Override
    public void handle(String type, String content) {
        try {
            JsonObject json = this.gson.fromJson(content, JsonObject.class);
            String requestedPath = json.has("filePath") ? json.get("filePath").getAsString() : "";
            JsonArray suppliedOperations = json.has("operations") ? json.getAsJsonArray("operations") : new JsonArray();
            String status = json.has("status") ? json.get("status").getAsString() : "M";
            boolean nativePatch = this.hasNativeOperations(suppliedOperations);
            String workingDirectory = this.resolveWorkingDirectory();
            String filePath = this.resolveFilePath(requestedPath, workingDirectory);
            JsonArray operations = nativePatch ? this.freezeOperationPaths(suppliedOperations, workingDirectory) : suppliedOperations;
            JsonObject reviewOrigin = this.captureReviewOrigin(operations, json);

            LOG.info("Showing editable diff for file: " + filePath + " with " + operations.size() + " operations, status: " + status);

            boolean isNewFile = "A".equals(status);
            if (!isNewFile && !(nativePatch && "D".equals(status))) {
                File file = new File(NodeDetector.toVfsPath(filePath));
                if (!file.exists()) {
                    LOG.warn("File does not exist: " + filePath);
                    this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.fileNotFoundDetail", filePath));
                    return;
                }
            }

            if (!this.fileOperations.isPathWithinProject(filePath)) {
                // Reviewing outside the project cannot write back, so show the change read-only instead of failing.
                LOG.info("Showing read-only diff for file outside project directory: " + filePath);
                ApplicationManager.getApplication().invokeLater(() ->
                        this.showReadOnlyDiff(filePath, operations, status, nativePatch));
                return;
            }

            ApplicationManager.getApplication().invokeLater(() ->
                    this.showEditableDiff(filePath, requestedPath, operations, status, nativePatch, reviewOrigin));
        } catch (Exception e) {
            LOG.error("Failed to parse show_editable_diff request: " + e.getMessage(), e);
        }
    }

    void showEditableDiff(String filePath, String requestedPath, JsonArray operations, String status,
                          boolean nativePatch, JsonObject reviewOrigin) {
        try {
            ContentSnapshot snapshot = this.captureContent(filePath, operations, status, nativePatch, true);
            if (snapshot == null) {
                return;
            }
            String originalContent = snapshot.originalContent();
            String currentContent = snapshot.currentContent();

            String fileName = new File(filePath).getName();
            String tabName = ClaudeCodeGuiBundle.message("diff.tabName", fileName, operations.size());

            InteractiveDiffRequest request = snapshot.isNewFile()
                    ? InteractiveDiffRequest.forNewFile(filePath, currentContent, tabName)
                    : InteractiveDiffRequest.forModifiedFile(filePath, originalContent, currentContent, tabName);

            LOG.info("Diff request created - original length: " + originalContent.length() + ", current length: " + currentContent.length());

            InteractiveDiffManager.showInteractiveDiff(this.context.getProject(), request)
                    .thenAccept(result -> {
                        if (nativePatch) {
                            this.handleNativeDiffResult(result, filePath, requestedPath, operations, status, reviewOrigin,
                                    snapshot.reviewedFile());
                        } else {
                            this.handleTextDiffResult(result, filePath, requestedPath, snapshot, reviewOrigin);
                        }
                    })
                    .exceptionally(e -> {
                        LOG.error("Error in interactive diff: " + e.getMessage(), e);
                        this.browserBridge.sendDiffResult(requestedPath, "REJECT", null,
                                ClaudeCodeGuiBundle.message("diff.openFailed"), reviewOrigin);
                        return null;
                    });

            LOG.info("Interactive editable diff view opened for: " + filePath);
        } catch (IllegalArgumentException refused) {
            // An undo plan that cannot be rebuilt is an expected answer, not an internal error.
            // With no baseline nothing may be applied or rejected, but the edits stay reviewable.
            LOG.warn("Showing recorded edits only for " + filePath + ": " + refused.getMessage());
            this.showRecordedEdits(filePath, operations, refused.getMessage());
        } catch (Exception e) {
            LOG.error("Failed to show editable diff: " + e.getMessage(), e);
            this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.openFailedDetail", e.getMessage()));
        }
    }

    /** Shows the change without the accept/reject flow, whose write-back is confined to the project. */
    void showReadOnlyDiff(String filePath, JsonArray operations, String status, boolean nativePatch) {
        try {
            ContentSnapshot snapshot = this.captureContent(filePath, operations, status, nativePatch, false);
            if (snapshot == null) {
                return;
            }

            String fileName = new File(filePath).getName();
            FileType fileType = FileTypeManager.getInstance().getFileTypeByFileName(fileName);
            DiffContentFactory contents = DiffContentFactory.getInstance();
            SimpleDiffRequest request = new SimpleDiffRequest(
                    ClaudeCodeGuiBundle.message("diff.readOnlyTabName", fileName, operations.size()),
                    contents.create(this.context.getProject(), snapshot.originalContent(), fileType),
                    contents.create(this.context.getProject(), snapshot.currentContent(), fileType),
                    ClaudeCodeGuiBundle.message("diff.editBefore", fileName),
                    ClaudeCodeGuiBundle.message("diff.editAfter", fileName)
            );

            DiffManager.getInstance().showDiff(this.context.getProject(), request);
            LOG.info("Read-only diff view opened for: " + filePath);
        } catch (IllegalArgumentException refused) {
            LOG.warn("Showing recorded edits only for " + filePath + ": " + refused.getMessage());
            this.showRecordedEdits(filePath, operations, refused.getMessage());
        } catch (Exception e) {
            LOG.error("Failed to show read-only diff: " + e.getMessage(), e);
            this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.openFailedDetail", e.getMessage()));
        }
    }

    /** Reads both sides of the review diff, or returns null after reporting a read failure. */
    private ContentSnapshot captureContent(String filePath, JsonArray operations, String status, boolean nativePatch, boolean editable) {
        boolean isNewFile = "A".equals(status);
        String currentContent = "";
        String diskContent = null;
        Charset charset = StandardCharsets.UTF_8;

        VirtualFile vFile = LocalFileSystem.getInstance().refreshAndFindFileByPath(NodeDetector.toVfsPath(filePath));
        if (vFile != null) {
            charset = vFile.getCharset() != null ? vFile.getCharset() : StandardCharsets.UTF_8;
            try {
                // A loaded editor can have unsaved changes. Freeze the disk
                // contents separately so a CLI write cannot be hidden by that buffer.
                diskContent = new String(Files.readAllBytes(Path.of(filePath)), charset);
                vFile.refresh(false, false);
                Document document = FileDocumentManager.getInstance().getCachedDocument(vFile);
                currentContent = document == null ? diskContent : document.getText();
            } catch (IOException e) {
                LOG.error("Failed to read file content: " + filePath, e);
                this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.fileReadFailedDetail", e.getMessage()));
                return null;
            }
        }

        String originalContent;
        if (nativePatch || editable) {
            originalContent = FileChangeUndoPlan.rebuildForReview(filePath, vFile == null ? null : currentContent, operations, status,
                    !nativePatch && isNewFile).content();
        } else {
            originalContent = isNewFile ? "" : ContentRebuildUtil.rebuildBeforeContent(currentContent, operations);
        }
        ReviewedFile reviewed = diskContent == null ? null : new ReviewedFile(currentContent, diskContent, charset);
        return new ContentSnapshot(originalContent == null ? "" : originalContent, currentContent, isNewFile, reviewed);
    }

    /** Both sides of a review diff and the file as opened. */
    record ContentSnapshot(String originalContent, String currentContent, boolean isNewFile, ReviewedFile reviewedFile) {
    }

    /** The editor and disk baselines can differ if the user has unsaved changes. */
    record ReviewedFile(String editorContent, String diskContent, Charset charset) {
    }

    void showRecordedEdits(String filePath, JsonArray operations, String refusal) {
        String before = joinRecordedText(operations, "oldString");
        String after = joinRecordedText(operations, "newString");
        if (before.isEmpty() && after.isEmpty()) {
            this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.openFailedDetail", refusal));
            return;
        }
        try {
            String fileName = new File(filePath).getName();
            FileType fileType = FileTypeManager.getInstance().getFileTypeByFileName(fileName);
            DiffContentFactory contents = DiffContentFactory.getInstance();
            DiffManager.getInstance().showDiff(this.context.getProject(), new SimpleDiffRequest(
                    ClaudeCodeGuiBundle.message("diff.edit", fileName) + " " + ClaudeCodeGuiBundle.message("diff.editOnly"),
                    contents.create(this.context.getProject(), before, fileType),
                    contents.create(this.context.getProject(), after, fileType),
                    ClaudeCodeGuiBundle.message("diff.editBefore", fileName),
                    ClaudeCodeGuiBundle.message("diff.editAfter", fileName)));
        } catch (Exception e) {
            LOG.error("Failed to show recorded edits: " + e.getMessage(), e);
            this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.openFailedDetail", e.getMessage()));
        }
    }

    /** The tool's recorded snippets in order, which are not the whole file. */
    static String joinRecordedText(JsonArray operations, String field) {
        StringJoiner joined = new StringJoiner("\n");
        for (var operation : operations) {
            JsonObject op = operation.getAsJsonObject();
            String text = op.has(field) && !op.get(field).isJsonNull() ? op.get(field).getAsString() : "";
            if (!text.isEmpty()) {
                joined.add(text);
            }
        }
        return joined.toString();
    }

    void handleTextDiffResult(DiffResult result, String filePath, String requestedPath, ContentSnapshot snapshot, JsonObject reviewOrigin) {
        this.finishDiffReview(result, filePath, requestedPath, reviewOrigin, snapshot.reviewedFile(), () -> {
            if (!snapshot.isNewFile()) {
                this.writeEditedProposal(filePath, snapshot.reviewedFile(), snapshot.originalContent());
                return;
            }
            ReviewedFile reviewedFile = snapshot.reviewedFile();
            VirtualFile file = this.findUnchangedReviewedFile(Path.of(filePath), reviewedFile);
            var documents = FileDocumentManager.getInstance();
            Document document = documents.getCachedDocument(file);
            if (document != null && documents.isDocumentUnsaved(document)) {
                throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
            }
            WriteAction.run(() -> file.delete(this));
        });
    }

    private boolean hasNativeOperations(JsonArray operations) {
        for (var element : operations) {
            if (element.isJsonObject() && element.getAsJsonObject().has("fileChangeKind")) {
                return true;
            }
        }
        return false;
    }

    private String resolveWorkingDirectory() {
        var session = this.context.getSession();
        String cwd = session == null ? null : session.getCwd();
        return cwd == null || cwd.isBlank() ? this.context.getProject().getBasePath() : cwd;
    }

    private String resolveFilePath(String filePath, String workingDirectory) {
        Path path = Path.of(WslPathUtil.toVfsPath(filePath));
        if (!path.isAbsolute()) {
            path = Path.of(WslPathUtil.toVfsPath(workingDirectory)).resolve(path);
        }
        return path.normalize().toString();
    }

    private JsonArray freezeOperationPaths(JsonArray operations, String workingDirectory) {
        // The diff can outlive its chat's directory selection, including relative rename sources.
        JsonArray frozen = operations.deepCopy();
        for (var element : frozen) {
            if (element.isJsonObject()) {
                JsonObject operation = element.getAsJsonObject();
                if (operation.has("moveFrom") && !operation.get("moveFrom").isJsonNull()) {
                    operation.addProperty("moveFrom", this.resolveFilePath(operation.get("moveFrom").getAsString(), workingDirectory));
                }
            }
        }
        return frozen;
    }

    private JsonObject captureReviewOrigin(JsonArray operations, JsonObject request) {
        var session = this.context.getSession();
        JsonObject origin = new JsonObject();
        origin.addProperty("sessionId", session == null ? null : session.getSessionId());
        String provider = session == null ? this.context.getCurrentProvider() : session.getProvider();
        origin.addProperty("provider", provider);
        var transcriptIdentity = request.get("transcriptIdentity");
        if (transcriptIdentity != null && transcriptIdentity.isJsonPrimitive() && transcriptIdentity.getAsJsonPrimitive().isString()) {
            origin.add("transcriptIdentity", transcriptIdentity.deepCopy());
        }
        var keys = new LinkedHashSet<String>();
        for (var element : operations) {
            if (element.isJsonObject()) {
                JsonObject operation = element.getAsJsonObject();
                // AGY uses the same fingerprint live and after restoration. Its
                // ledgerKey already carries that fingerprint for older callers.
                var key = operation.get("codex".equals(provider) ? "ledgerKey" : "editKey");
                if (key == null && "gemini".equals(provider)) {
                    key = operation.get("ledgerKey");
                }
                if (key != null && key.isJsonPrimitive() && key.getAsJsonPrimitive().isString() && !key.getAsString().isBlank()) {
                    keys.add(key.getAsString());
                }
            }
        }
        JsonArray ledgerKeys = new JsonArray();
        keys.forEach(ledgerKeys::add);
        origin.add("ledgerKeys", ledgerKeys);
        return origin;
    }

    void handleNativeDiffResult(DiffResult result, String filePath, String requestedPath,
                                JsonArray operations, String status, JsonObject reviewOrigin, ReviewedFile reviewedFile) {
        if (this.context.isDisposed() || this.context.getProject().isDisposed()) {
            return;
        }
        if (result.isRejected()) {
            // A diff decision belongs to the chat and operations that opened it.
            JsonObject undo = reviewOrigin.deepCopy();
            undo.addProperty("filePath", filePath);
            undo.addProperty("resultFilePath", requestedPath);
            undo.addProperty("status", status);
            undo.add("operations", operations);
            // The pooled undo must restore the version that the user actually reviewed.
            undo.addProperty("expectedContent", reviewedFile == null ? null : reviewedFile.editorContent());
            this.undoSubmission.accept(undo);
            return;
        }
        this.finishDiffReview(result, filePath, requestedPath, reviewOrigin, reviewedFile, null);
    }

    @FunctionalInterface
    private interface DiffWrite {
        void run() throws IOException;
    }

    private void finishDiffReview(DiffResult result, String filePath, String requestedPath, JsonObject reviewOrigin,
                                  ReviewedFile reviewedFile, DiffWrite reject) {
        if (!result.isApplied() && !result.isRejected()) {
            this.browserBridge.sendDiffResult(requestedPath, "DISMISS", null, null, reviewOrigin);
            return;
        }
        String action = result.isApplied() ? "APPLY" : "REJECT";
        ApplicationManager.getApplication().invokeLater(() -> {
            try {
                if (this.context.isDisposed() || this.context.getProject().isDisposed()) {
                    return;
                }
                if (!this.fileOperations.isPathWithinProject(filePath)) {
                    throw new IOException("File path is outside the project directory");
                }
                // Applying an unchanged proposal only acknowledges the captured edits. Rewriting
                // the old snapshot would discard any changes made while the diff was open.
                if (result.isApplied()) {
                    String proposedContent = Objects.requireNonNull(result.getFinalContent());
                    String reviewedContent = reviewedFile == null ? "" : reviewedFile.editorContent();
                    if (!sameReviewedContent(reviewedContent, proposedContent)) {
                        this.writeEditedProposal(filePath, reviewedFile, proposedContent);
                    }
                } else {
                    reject.run();
                }
                this.browserBridge.sendDiffResult(requestedPath, action, null, null, reviewOrigin);
            } catch (Exception failure) {
                String error = failure.getMessage();
                this.browserBridge.sendDiffResult(requestedPath, action, null,
                        error == null || error.isBlank() ? failure.toString() : error, reviewOrigin);
            }
        });
    }

    private void writeEditedProposal(String filePath, ReviewedFile reviewedFile, String proposedContent) throws IOException {
        String vfsPath = WslPathUtil.toVfsPath(filePath);
        Path path = Path.of(filePath);
        if (reviewedFile == null) {
            Files.createDirectories(path.getParent());
            try {
                Files.writeString(path, proposedContent, StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW);
            } catch (FileAlreadyExistsException e) {
                throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"), e);
            }
            LocalFileSystem.getInstance().refreshAndFindFileByPath(vfsPath);
            return;
        }
        VirtualFile file = this.findUnchangedReviewedFile(path, reviewedFile);
        FileDocumentManager documents = FileDocumentManager.getInstance();
        Document document = documents.getDocument(file);
        if (document != null) {
            WriteCommandAction.runWriteCommandAction(this.context.getProject(), "Review Session Changes", null,
                    () -> this.saveReviewedDocument(document, documents, proposedContent));
        } else {
            Files.writeString(path, LineSeparatorUtil.normalizeToMatch(proposedContent, reviewedFile.diskContent()), reviewedFile.charset(),
                    StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
            LocalFileSystem.getInstance().refreshAndFindFileByPath(vfsPath);
        }
    }

    private void saveReviewedDocument(Document document, FileDocumentManager documents, String content) {
        String previous = document.getText();
        document.setText(documentText(content));
        // Save actions that strip whitespace can change text outside the reviewed edit.
        documents.saveDocumentAsIs(document);
        if (documents.isDocumentUnsaved(document)) {
            // A failed review must leave the editor ready to retry against the same baseline.
            document.setText(previous);
            throw new IllegalStateException(ClaudeCodeGuiBundle.message("file.saveFailed"));
        }
    }

    /** Text decoded from disk keeps a UTF-8 BOM, but the VFS writes the file's BOM itself on save. */
    static String documentText(String content) {
        String text = LineSeparatorUtil.normalizeToLF(content);
        return text.startsWith("\uFEFF") ? text.substring(1) : text;
    }

    private VirtualFile findUnchangedReviewedFile(Path path, ReviewedFile reviewedFile) throws IOException {
        if (reviewedFile == null || !Files.isRegularFile(path)) {
            throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
        }
        Charset charset = reviewedFile.charset();
        VirtualFile file = LocalFileSystem.getInstance().refreshAndFindFileByPath(WslPathUtil.toVfsPath(path.toString()));
        if (file == null) {
            throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
        }
        file.refresh(false, false);
        FileDocumentManager documents = FileDocumentManager.getInstance();
        Document document = documents.getCachedDocument(file);
        String diskContent = new String(Files.readAllBytes(path), charset);
        String editorContent = document == null ? diskContent : document.getText();
        String reviewedText = reviewedFile.editorContent();
        // The disk must contain the reviewed text before a write. This allows a
        // save of the exact reviewed buffer while the diff was open.
        if (!LineSeparatorUtil.editorMatchesDisk(reviewedText, diskContent)
                || (document != null && !LineSeparatorUtil.editorMatchesDisk(editorContent, reviewedText))) {
            throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
        }
        return file;
    }

    /**
     * Compares the reviewed snapshot with the file's current text on LF. The review can
     * capture raw CRLF bytes before an editor loads the document, while a loaded
     * Document always holds LF internally; a separator-only difference is not an edit.
     *
     * @param reviewed the content captured when the diff opened
     * @param current  the file's content read at apply time
     * @return true when the two differ only by line separators or not at all
     */
    static boolean sameReviewedContent(String reviewed, String current) {
        return LineSeparatorUtil.normalizeToLF(reviewed).equals(LineSeparatorUtil.normalizeToLF(current));
    }
}
