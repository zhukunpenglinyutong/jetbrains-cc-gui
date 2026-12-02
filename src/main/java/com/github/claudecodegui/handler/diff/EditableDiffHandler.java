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
            String workingDirectory = nativePatch ? this.resolveWorkingDirectory() : null;
            String filePath = nativePatch ? this.resolveFilePath(requestedPath, workingDirectory) : requestedPath;
            JsonArray operations = nativePatch ? this.freezeOperationPaths(suppliedOperations, workingDirectory) : suppliedOperations;
            JsonObject reviewOrigin = nativePatch ? this.captureReviewOrigin(operations) : null;

            LOG.info("Showing editable diff for file: " + filePath + " with " + operations.size() + " operations, status: " + status);

            boolean isNewFile = "A".equals(status);
            if (!isNewFile && !(nativePatch && "D".equals(status))) {
                File file = new File(NodeDetector.toVfsPath(filePath));
                if (!file.exists()) {
                    LOG.warn("File does not exist: " + filePath);
                    this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.fileNotFoundDetail", filePath));
                    if (!nativePatch) {
                        this.browserBridge.sendRemoveFileFromEdits(filePath);
                    }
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
            ContentSnapshot snapshot = this.captureContent(filePath, operations, status, nativePatch);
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
                                    snapshot.fileExists() ? currentContent : null);
                        } else {
                            this.handleDiffResult(result, filePath, originalContent, snapshot.isNewFile());
                        }
                    })
                    .exceptionally(e -> {
                        LOG.error("Error in interactive diff: " + e.getMessage(), e);
                        this.browserBridge.sendDiffResult(requestedPath, "REJECT", null, e.getMessage(), reviewOrigin);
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
            ContentSnapshot snapshot = this.captureContent(filePath, operations, status, nativePatch);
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
    private ContentSnapshot captureContent(String filePath, JsonArray operations, String status, boolean nativePatch) {
        boolean isNewFile = "A".equals(status);
        String currentContent = "";
        Charset charset = StandardCharsets.UTF_8;

        VirtualFile vFile = LocalFileSystem.getInstance().refreshAndFindFileByPath(NodeDetector.toVfsPath(filePath));
        if (vFile != null) {
            vFile.refresh(false, false);
            charset = vFile.getCharset() != null ? vFile.getCharset() : StandardCharsets.UTF_8;
            try {
                Document document = nativePatch ? FileDocumentManager.getInstance().getDocument(vFile) : null;
                currentContent = document == null ? new String(vFile.contentsToByteArray(), charset) : document.getText();
            } catch (IOException e) {
                LOG.error("Failed to read file content: " + filePath, e);
                this.browserBridge.showErrorToast(ClaudeCodeGuiBundle.message("diff.fileReadFailedDetail", e.getMessage()));
                return null;
            }
        }

        String originalContent = nativePatch
                ? FileChangeUndoPlan.rebuild(filePath, vFile == null ? null : currentContent, operations).content()
                : isNewFile
                ? ""
                : ContentRebuildUtil.rebuildBeforeContent(currentContent, operations);
        return new ContentSnapshot(originalContent == null ? "" : originalContent, currentContent, isNewFile, vFile != null);
    }

    /** Both sides of a review diff, with file existence tracked independently of empty content. */
    private record ContentSnapshot(String originalContent, String currentContent, boolean isNewFile, boolean fileExists) {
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

    private void handleDiffResult(DiffResult result, String filePath, String originalContent, boolean isNewFile) {
        if (result.isApplied()) {
            this.fileOperations.writeContentToFile(filePath, result.getFinalContent());
            this.browserBridge.sendDiffResult(filePath, "APPLY", result.getFinalContent(), null);
            return;
        }

        if (result.isRejected()) {
            if (isNewFile) {
                this.fileOperations.deleteFile(filePath);
            } else {
                this.fileOperations.writeContentToFile(filePath, originalContent);
            }
            this.browserBridge.sendRemoveFileFromEdits(filePath);
            this.browserBridge.sendDiffResult(filePath, "REJECT", null, null);
            return;
        }

        LOG.info("Diff dismissed for: " + filePath);
        this.browserBridge.sendDiffResult(filePath, "DISMISS", null, null);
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

    private JsonObject captureReviewOrigin(JsonArray operations) {
        var session = this.context.getSession();
        JsonObject origin = new JsonObject();
        origin.addProperty("sessionId", session == null ? null : session.getSessionId());
        origin.addProperty("provider", session == null ? this.context.getCurrentProvider() : session.getProvider());
        var keys = new LinkedHashSet<String>();
        for (var element : operations) {
            if (element.isJsonObject()) {
                var key = element.getAsJsonObject().get("ledgerKey");
                if (key != null && key.isJsonPrimitive() && !key.getAsString().isBlank()) {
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
                                      JsonArray operations, String status, JsonObject reviewOrigin, String reviewedContent) {
        if (result.isRejected()) {
            // A diff decision belongs to the chat and operations that opened it.
            JsonObject undo = reviewOrigin.deepCopy();
            undo.addProperty("filePath", filePath);
            undo.addProperty("resultFilePath", requestedPath);
            undo.addProperty("status", status);
            undo.add("operations", operations);
            this.undoSubmission.accept(undo);
            return;
        }
        if (!result.isApplied()) {
            this.browserBridge.sendDiffResult(requestedPath, "DISMISS", null, null, reviewOrigin);
            return;
        }
        ApplicationManager.getApplication().invokeLater(() -> {
            try {
                if (!this.fileOperations.isPathWithinProject(filePath)) {
                    throw new IOException("File path is outside the project directory");
                }
                // Applying an unchanged proposal only acknowledges the captured edits. Rewriting
                // the old snapshot would discard any changes made while the diff was open.
                String proposedContent = Objects.requireNonNull(result.getFinalContent());
                if (!LineSeparatorUtil.normalizeToLF(reviewedContent).equals(proposedContent)) {
                    this.writeEditedProposal(filePath, reviewedContent, proposedContent);
                }
                this.browserBridge.sendDiffResult(requestedPath, "APPLY", null, null, reviewOrigin);
            } catch (Exception failure) {
                String error = failure.getMessage();
                this.browserBridge.sendDiffResult(requestedPath, "APPLY", null,
                        error == null || error.isBlank() ? failure.toString() : error, reviewOrigin);
            }
        });
    }

    private void writeEditedProposal(String filePath, String reviewedContent, String proposedContent) throws IOException {
        String vfsPath = WslPathUtil.toVfsPath(filePath);
        Path path = Path.of(filePath);
        if (reviewedContent == null) {
            Files.createDirectories(path.getParent());
            try {
                Files.writeString(path, proposedContent, StandardCharsets.UTF_8, StandardOpenOption.CREATE_NEW);
            } catch (FileAlreadyExistsException e) {
                throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"), e);
            }
            LocalFileSystem.getInstance().refreshAndFindFileByPath(vfsPath);
            return;
        }
        VirtualFile file = LocalFileSystem.getInstance().refreshAndFindFileByPath(vfsPath);
        if (file == null) {
            throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
        }
        Document document = FileDocumentManager.getInstance().getDocument(file);
        Charset charset = file.getCharset() == null ? StandardCharsets.UTF_8 : file.getCharset();
        String currentContent = document != null ? document.getText() : new String(file.contentsToByteArray(), charset);
        if (!sameReviewedContent(reviewedContent, currentContent)) {
            throw new IOException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
        }
        if (document != null) {
            WriteCommandAction.runWriteCommandAction(this.context.getProject(), "Review Session Changes", null,
                    () -> document.setText(proposedContent));
            FileDocumentManager.getInstance().saveDocument(document);
        } else {
            Files.writeString(path, LineSeparatorUtil.normalizeToMatch(proposedContent, currentContent), charset,
                    StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
            LocalFileSystem.getInstance().refreshAndFindFileByPath(vfsPath);
        }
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
