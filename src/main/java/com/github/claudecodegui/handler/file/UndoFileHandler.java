package com.github.claudecodegui.handler.file;

import com.github.claudecodegui.util.ProjectPathUtils;
import com.github.claudecodegui.util.WslPathUtil;
import com.github.claudecodegui.util.FileChangeUndoPlan;
import com.github.claudecodegui.util.LineSeparatorUtil;
import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;

import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.command.WriteCommandAction;
import com.intellij.openapi.diagnostic.Logger;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.Computable;
import com.intellij.openapi.vfs.LocalFileSystem;
import com.intellij.openapi.vfs.VirtualFile;

import java.io.IOException;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.Arrays;
import java.util.List;

/**
 * Handler for undoing single file changes.
 * Supports reverting modified files and deleting newly added files.
 */
public class UndoFileHandler extends BaseMessageHandler {

    private static final Logger LOG = Logger.getInstance(UndoFileHandler.class);
    private static final Gson GSON = new Gson();

    private static final String[] SUPPORTED_TYPES = {
        "undo_file_changes",
        "undo_all_file_changes"
    };

    /** Creates the session file undo handler. */
    public UndoFileHandler(HandlerContext context) {
        super(context);
    }

    /** Returns the supported undo requests. */
    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES;
    }

    /** Routes single-file and batch undo requests. */
    @Override
    public boolean handle(String type, String content) {
        if ("undo_file_changes".equals(type)) {
            LOG.info("[UndoFileHandler] Handling: undo_file_changes");
            this.handleUndoFileChanges(content);
            return true;
        } else if ("undo_all_file_changes".equals(type)) {
            LOG.info("[UndoFileHandler] Handling: undo_all_file_changes");
            this.handleUndoAllFileChanges(content);
            return true;
        }
        return false;
    }

    /** Validates the undo target against project content roots. */
    private boolean isValidFilePath(String filePath) {
        Project project = this.context.getProject();
        if (project == null) {
            LOG.warn("[UndoFileHandler] Cannot validate path: project is null");
            return false;
        }
        String resolved = this.resolveFilePath(filePath);
        boolean isValid = ProjectPathUtils.isPathWithinProject(project, resolved)
                && !Files.isDirectory(Path.of(resolved));
        if (!isValid) {
            LOG.warn("[UndoFileHandler] File path outside project directory: " + filePath);
        }
        return isValid;
    }

    private void handleUndoFileChanges(String content) {
        JsonObject receipt = new JsonObject();
        String resultFilePath = null;
        try {
            JsonObject request = GSON.fromJson(content, JsonObject.class);
            copyReceiptFields(request, receipt, List.of("requestId", "sessionId", "provider", "ledgerKeys", "transcriptIdentity"));
            String filePath = request.has("filePath") ? request.get("filePath").getAsString() : null;
            // A reviewed diff keeps its browser identity while its filesystem target is already absolute.
            resultFilePath = request.has("resultFilePath") && !request.get("resultFilePath").isJsonNull()
                    ? request.get("resultFilePath").getAsString() : filePath;
            String status = request.has("status") ? request.get("status").getAsString() : null;
            JsonArray operations = request.has("operations") ? request.getAsJsonArray("operations") : null;
            JsonElement expectedContent = request.get("expectedContent");

            if (filePath == null || filePath.isEmpty()) {
                this.sendError(resultFilePath, "File path is required", receipt);
                return;
            }

            String workingDirectory = this.resolveUndoDirectory();
            String undoPath = this.resolveFilePath(filePath, workingDirectory);
            // Validate the same target that the deferred write will use.
            if (!this.isValidFilePath(undoPath)) {
                this.sendError(resultFilePath, "Invalid file path: path must be within project directory", receipt);
                return;
            }

            if (status == null || status.isEmpty()) {
                this.sendError(resultFilePath, "File status is required", receipt);
                return;
            }

            LOG.info("[UndoFileHandler] Undoing changes for file: " + filePath + ", status: " + status);

            // Plan on the pooled thread. IDE writes verify their snapshots
            // again on the EDT just before changing the file.
            String replyPath = resultFilePath;
            ApplicationManager.getApplication().executeOnPooledThread(() -> {
                try {
                    boolean nativeOperations = this.hasNativeOperations(operations);
                    if (nativeOperations || "A".equals(status)) {
                        this.restoreNativeEdits(undoPath, status, this.resolveOperationPaths(operations, workingDirectory), expectedContent, !nativeOperations);
                    } else if ("M".equals(status)) {
                        // Modified file: reverse the edits
                        if (operations == null || operations.isEmpty()) {
                            this.sendError(replyPath, "No operations to undo", receipt);
                            return;
                        }
                        this.reverseEdits(undoPath, operations);
                    } else {
                        this.sendError(replyPath, "Unknown file status: " + status, receipt);
                        return;
                    }

                    // Send success callback
                    this.sendSuccess(replyPath, receipt);

                } catch (Exception | Error e) {
                    // The webview keeps the file locked until a reply arrives, so even an Error must answer.
                    this.logUndoFailure("[UndoFileHandler] Failed to undo file changes: " + e.getMessage(), e);
                    this.sendError(replyPath, e.getMessage(), receipt);
                    if (e instanceof Error error) {
                        throw error;
                    }
                }
            });

        } catch (Exception e) {
            LOG.error("[UndoFileHandler] Failed to parse undo request: " + e.getMessage(), e);
            this.sendError(resultFilePath, "Invalid request: " + e.getMessage(), receipt);
        }
    }

    private void handleUndoAllFileChanges(String content) {
        JsonObject receipt = new JsonObject();
        try {
            JsonObject request = GSON.fromJson(content, JsonObject.class);
            copyReceiptFields(request, receipt, List.of("requestId"));
            JsonArray files = request.has("files") ? request.getAsJsonArray("files") : null;

            if (files == null || files.isEmpty()) {
                this.sendAllError("No files to undo", new JsonArray(), receipt);
                return;
            }

            LOG.info("[UndoFileHandler] Undoing changes for " + files.size() + " files");
            String workingDirectory = this.resolveUndoDirectory();
            ApplicationManager.getApplication().executeOnPooledThread(() -> {
                int successCount = 0;
                int failCount = 0;
                JsonArray successfulFiles = new JsonArray();
                StringBuilder errors = new StringBuilder();
                Error fatal = null;

                for (int i = 0; i < files.size() && fatal == null; i++) {
                    String filePath = null;
                    try {
                        var fileEntry = files.get(i);
                        if (!fileEntry.isJsonObject()) {
                            throw new IllegalArgumentException("Invalid file entry");
                        }
                        JsonObject fileObj = fileEntry.getAsJsonObject();
                        filePath = fileObj.has("filePath") ? fileObj.get("filePath").getAsString() : null;
                        String status = fileObj.has("status") ? fileObj.get("status").getAsString() : null;
                        JsonArray operations = fileObj.has("operations") ? fileObj.getAsJsonArray("operations") : null;
                        if (filePath == null || filePath.isEmpty()) {
                            throw new IllegalArgumentException("Missing path");
                        }
                        String undoPath = this.resolveFilePath(filePath, workingDirectory);
                        // Session selection can change while this work waits for the EDT.
                        if (!this.isValidFilePath(undoPath)) {
                            throw new IllegalArgumentException("Invalid path (outside project)");
                        }
                        boolean nativeOperations = this.hasNativeOperations(operations);
                        if (nativeOperations || "A".equals(status)) {
                            this.restoreNativeEdits(undoPath, status, this.resolveOperationPaths(operations, workingDirectory), null, !nativeOperations);
                        } else if ("M".equals(status)) {
                            // Modified file: reverse the edits
                            this.reverseEdits(undoPath, operations);
                        } else {
                            throw new IllegalArgumentException("Unknown file status: " + status);
                        }
                        successCount++;
                        successfulFiles.add(filePath);
                        LOG.info("[UndoFileHandler] Successfully undone: " + filePath);
                    } catch (Exception | Error e) {
                        failCount++;
                        String target = filePath == null ? "File " + i : filePath;
                        errors.append(target).append(": ").append(e.getMessage()).append("; ");
                        this.logUndoFailure("[UndoFileHandler] Failed to undo " + target + ": " + e.getMessage(), e);
                        // Stop at an Error, but still report the files already restored.
                        fatal = e instanceof Error error ? error : null;
                    }
                }

                if (failCount == 0) {
                    this.sendAllSuccess(successCount, receipt);
                } else {
                    this.sendAllError(errors.toString(), successfulFiles, receipt);
                }
                if (fatal != null) {
                    throw fatal;
                }
            });

        } catch (Exception e) {
            LOG.error("[UndoFileHandler] Failed to parse batch undo request: " + e.getMessage(), e);
            this.sendAllError("Invalid request: " + e.getMessage(), new JsonArray(), receipt);
        }
    }

    private void reverseEdits(String filePath, JsonArray operations) throws Exception {
        Path path = Path.of(filePath);
        byte[] diskSnapshot = readDiskSnapshot(path);
        VirtualFile file = LocalFileSystem.getInstance().refreshAndFindFileByPath(WslPathUtil.toVfsPath(filePath));
        if (diskSnapshot == null || file == null || !file.exists()) {
            throw new Exception("File not found: " + filePath);
        }

        // Resolve the editor after refreshing, then compare against the disk bytes read before the refresh.
        file.refresh(false, false);
        Document document = this.readDocument(file);
        if (document == null) {
            throw new Exception("Cannot get document for: " + filePath);
        }

        // Document reads need a read lock; plan computation stays off the EDT.
        String currentText = ApplicationManager.getApplication().runReadAction((Computable<String>) document::getText);
        UndoSnapshot snapshot = new UndoSnapshot(diskSnapshot, document, currentText);
        snapshot.verifyEditorBaseline(file.getCharset());
        String baseline = FileChangeUndoPlan.rebuild(filePath, currentText, operations).content();
        this.writeUndoDocument(path, snapshot, baseline);
        file.refresh(false, false);
        LOG.info("[UndoFileHandler] Successfully reversed edits for file: " + filePath);
    }

    private void writeUndoDocument(Path path, UndoSnapshot snapshot, String baseline) {
        this.runEdtWrite("Undo Session Changes", () -> {
            snapshot.verify(path);
            Document document = snapshot.document();
            document.setText(LineSeparatorUtil.normalizeToLF(baseline));
            FileDocumentManager documents = FileDocumentManager.getInstance();
            // The reverse plan already specifies the exact restored text.
            documents.saveDocumentAsIs(document);
            if (documents.isDocumentUnsaved(document)) {
                // Failed persistence must leave the original buffer available for retry.
                document.setText(snapshot.editorContent());
                throw new IllegalStateException(ClaudeCodeGuiBundle.message("file.saveFailed"));
            }
        });
    }

    private static byte[] readDiskSnapshot(Path path) throws IOException {
        try {
            return Files.readAllBytes(path);
        } catch (NoSuchFileException absent) {
            return null;
        }
    }

    private static Object fileKey(Path path) throws IOException {
        return Files.readAttributes(path, BasicFileAttributes.class, LinkOption.NOFOLLOW_LINKS).fileKey();
    }

    record UndoSnapshot(byte[] diskContent, Document document, String editorContent, Object expectedFileKey) {
        UndoSnapshot(byte[] diskContent, Document document, String editorContent) {
            this(diskContent, document, editorContent, null);
        }

        void verifyEditorBaseline(Charset charset) {
            // An unsynchronized buffer may already be missing a CLI or external edit at capture time.
            if (this.document != null && !LineSeparatorUtil.editorMatchesDisk(this.editorContent, new String(this.diskContent, charset))) {
                throw new IllegalArgumentException(ClaudeCodeGuiBundle.message("diff.undoContentChanged"));
            }
        }

        void verify(Path path) {
            try {
                // The IDE buffer can still be unchanged while the CLI is writing to disk.
                if ((this.expectedFileKey == null || this.expectedFileKey.equals(fileKey(path)))
                        && Arrays.equals(this.diskContent, readDiskSnapshot(path)) && (this.document == null
                        || this.editorContent.contentEquals(this.document.getImmutableCharSequence()))) {
                    return;
                }
            } catch (IOException failure) {
                throw new IllegalArgumentException(ClaudeCodeGuiBundle.message("diff.undoContentChanged"), failure);
            }
            throw new IllegalArgumentException(ClaudeCodeGuiBundle.message("diff.undoContentChanged"));
        }
    }

    /** A refused plan is an expected answer, so it must not raise the IDE's internal error report. */
    private void logUndoFailure(String message, Throwable failure) {
        if (failure instanceof IllegalArgumentException) {
            LOG.warn(message);
        } else {
            LOG.error(message, failure);
        }
    }

    /** Undo runs on a pooled thread, and the platform asserts a read lock around this lookup. */
    Document readDocument(VirtualFile file) {
        return ApplicationManager.getApplication().runReadAction(
                (Computable<Document>) () -> FileDocumentManager.getInstance().getDocument(file));
    }

    private String resolveFilePath(String filePath) {
        return this.resolveFilePath(filePath, this.resolveUndoDirectory());
    }

    private String resolveUndoDirectory() {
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

    private JsonArray resolveOperationPaths(JsonArray operations, String workingDirectory) {
        if (operations == null || operations.isEmpty()) {
            throw new IllegalArgumentException("No operations to undo");
        }
        JsonArray resolved = operations.deepCopy();
        for (var element : resolved) {
            if (element.isJsonObject()) {
                JsonObject operation = element.getAsJsonObject();
                if (operation.has("moveFrom") && !operation.get("moveFrom").isJsonNull()) {
                    operation.addProperty("moveFrom", this.resolveFilePath(operation.get("moveFrom").getAsString(), workingDirectory));
                }
            }
        }
        return resolved;
    }

    private boolean hasNativeOperations(JsonArray operations) {
        if (operations == null) {
            return false;
        }
        for (var element : operations) {
            if (element.isJsonObject() && element.getAsJsonObject().has("fileChangeKind")) {
                return true;
            }
        }
        return false;
    }

    void restoreNativeEdits(String filePath, String status, JsonArray operations, JsonElement expectedContent, boolean legacyCreation) throws Exception {
        if (!List.of("A", "M", "D", "R").contains(status == null ? "" : status)) {
            throw new IllegalArgumentException("Unknown file status: " + status);
        }
        for (var element : operations) {
            JsonObject op = element.getAsJsonObject();
            if (op.has("moveFrom") && !op.get("moveFrom").isJsonNull()) {
                String source = op.get("moveFrom").getAsString();
                if (!this.isValidFilePath(source)) {
                    throw new IllegalArgumentException("Rename source is outside the project directory");
                }
            }
        }
        Path currentPath = Path.of(this.resolveFilePath(filePath));
        byte[] diskSnapshot = readDiskSnapshot(currentPath);
        VirtualFile file = diskSnapshot == null ? null : LocalFileSystem.getInstance().refreshAndFindFileByPath(WslPathUtil.toVfsPath(currentPath.toString()));
        if (file != null) {
            file.refresh(false, false);
        }
        Charset charset = file == null || file.getCharset() == null ? StandardCharsets.UTF_8 : file.getCharset();
        Document document = file == null ? null : this.readDocument(file);
        // Disk reads stay off the EDT; document reads take a read lock.
        String diskContent = diskSnapshot == null ? null : new String(diskSnapshot, charset);
        String currentContent = document != null
                ? ApplicationManager.getApplication().runReadAction((Computable<String>) document::getText)
                : diskContent;
        UndoSnapshot snapshot = new UndoSnapshot(diskSnapshot, document, currentContent);
        snapshot.verifyEditorBaseline(charset);
        verifyReviewedContent(diskContent, expectedContent);
        FileChangeUndoPlan plan = FileChangeUndoPlan.rebuildForReview(currentPath.toString(), currentContent, operations, status, legacyCreation);
        Path originalPath = Path.of(plan.filePath());
        if (!this.isValidFilePath(plan.filePath())) {
            throw new IllegalArgumentException("Baseline path is outside the project directory");
        }
        if (plan.content() != null && !originalPath.equals(currentPath) && Files.exists(originalPath)) {
            throw new IOException("Cannot restore rename: original path is occupied");
        }
        boolean rename = !originalPath.equals(currentPath);
        if (!rename && plan.content() != null && document != null) {
            this.writeUndoDocument(currentPath, snapshot, plan.content());
        } else {
            this.restoreFileBaseline(currentPath, originalPath, plan.content(), charset, snapshot);
        }
        LocalFileSystem.getInstance().refreshAndFindFileByPath(WslPathUtil.toVfsPath(originalPath.toString()));
        if (file != null) {
            file.refresh(false, false);
        }
    }

    static void verifyReviewedContent(String currentContent, JsonElement expectedContent) {
        if (expectedContent == null) {
            return; // A direct Undo action has no opened Diff to compare against.
        }
        boolean matches = expectedContent.isJsonNull() ? currentContent == null
                : currentContent != null && LineSeparatorUtil.editorMatchesDisk(expectedContent.getAsString(), currentContent);
        if (!matches) {
            throw new IllegalArgumentException(ClaudeCodeGuiBundle.message("diff.reviewContentChanged"));
        }
    }

    void restoreFileBaseline(Path current, Path original, String content, Charset charset, UndoSnapshot snapshot) throws IOException {
        snapshot.verify(current);
        if (content == null) {
            this.deleteDiskFile(current, snapshot);
            return;
        }
        if (current.equals(original)) {
            Files.createDirectories(original.getParent());
            if (snapshot.diskContent() == null) {
                Files.writeString(original, content, charset, StandardOpenOption.CREATE_NEW);
            } else {
                Files.writeString(original, content, charset, StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING);
            }
            return;
        }
        // Keep the current file until the original has been fully restored.
        // CREATE_NEW also protects against a concurrently recreated source.
        Files.createDirectories(original.getParent());
        Files.writeString(original, content, charset, StandardOpenOption.CREATE_NEW, StandardOpenOption.WRITE);
        Object restoredKey = fileKey(original);
        try {
            this.deleteDiskFile(current, snapshot);
        } catch (IOException | RuntimeException failure) {
            // The original may have been edited, replaced, or opened while waiting for the EDT.
            // If identity cannot be verified, keep both files and report the undo failure.
            if (restoredKey != null) {
                try {
                    this.deleteDiskFile(original, new UndoSnapshot(content.getBytes(charset), null, null, restoredKey));
                } catch (IOException | RuntimeException rollbackFailure) {
                    failure.addSuppressed(rollbackFailure);
                }
            }
            throw failure;
        }
    }

    /**
     * Runs an IDE mutation and its final snapshot check on the EDT.
     */
    private void runEdtWrite(String commandName, Runnable action) {
        runOnEdt(ApplicationManager.getApplication(),
                () -> WriteCommandAction.runWriteCommandAction(this.context.getProject(), commandName, null, action));
    }

    /** invokeAndWait wraps EDT failures in a RuntimeException; rethrow the original so callers can roll back. */
    static void runOnEdt(Application application, Runnable write) {
        if (application.isDispatchThread()) {
            write.run();
            return;
        }
        java.util.concurrent.atomic.AtomicReference<RuntimeException> failure = new java.util.concurrent.atomic.AtomicReference<>();
        application.invokeAndWait(() -> {
            try {
                write.run();
            } catch (RuntimeException e) {
                failure.set(e);
            }
        });
        if (failure.get() != null) {
            throw failure.get();
        }
    }

    /**
     * Deletes through the VFS when possible so open editors close instead of
     * resurrecting the file on the next save; falls back to plain Files when
     * the IDE or the VFS entry is unavailable.
     */
    private void deleteDiskFile(Path path, UndoSnapshot snapshot) throws IOException {
        Application application = ApplicationManager.getApplication();
        VirtualFile file = application == null ? null
                : LocalFileSystem.getInstance().findFileByPath(WslPathUtil.toVfsPath(path.toString()));
        if (application == null || file == null || !file.exists()) {
            snapshot.verify(path);
            Files.deleteIfExists(path);
            return;
        }
        java.util.concurrent.atomic.AtomicReference<IOException> failureRef = new java.util.concurrent.atomic.AtomicReference<>();
        this.runEdtWrite("Undo Session Changes", () -> {
            snapshot.verify(path);
            FileDocumentManager documents = FileDocumentManager.getInstance();
            Document document = documents.getCachedDocument(file);
            // The user can open or modify the buffer while the operation waits for the EDT.
            if (document != null && documents.isDocumentUnsaved(document)) {
                throw new IllegalArgumentException(ClaudeCodeGuiBundle.message("diff.undoContentChanged"));
            }
            try {
                file.delete(this);
            } catch (IOException e) {
                failureRef.set(e);
            }
        });
        if (failureRef.get() != null) {
            throw failureRef.get();
        }
    }

    private static void copyReceiptFields(JsonObject request, JsonObject receipt, List<String> fields) {
        for (String field : fields) {
            if (request.has(field)) {
                receipt.add(field, request.get(field).deepCopy());
            }
        }
    }

    private void sendSuccess(String filePath, JsonObject receipt) {
        JsonObject result = receipt.deepCopy();
        result.addProperty("success", true);
        result.addProperty("filePath", filePath != null ? filePath : "");

        String json = result.toString();
        LOG.info("[UndoFileHandler] Sending success callback: " + json);

        ApplicationManager.getApplication().invokeLater(() -> {
            this.callJavaScript("onUndoFileResult", this.escapeJs(json));
        });
    }

    private void sendError(String filePath, String error, JsonObject receipt) {
        JsonObject result = receipt.deepCopy();
        result.addProperty("success", false);
        result.addProperty("filePath", filePath != null ? filePath : "");
        result.addProperty("error", error);

        String json = result.toString();
        LOG.warn("[UndoFileHandler] Sending error callback: " + json);

        ApplicationManager.getApplication().invokeLater(() -> {
            this.callJavaScript("onUndoFileResult", this.escapeJs(json));
        });
    }

    private void sendAllSuccess(int count, JsonObject receipt) {
        JsonObject result = receipt.deepCopy();
        result.addProperty("success", true);
        result.addProperty("count", count);

        String json = GSON.toJson(result);
        LOG.info("[UndoFileHandler] Sending batch success callback: " + json);

        ApplicationManager.getApplication().invokeLater(() -> {
            this.callJavaScript("onUndoAllFileResult", this.escapeJs(json));
        });
    }

    private void sendAllError(String error, JsonArray successfulFiles, JsonObject receipt) {
        JsonObject result = receipt.deepCopy();
        result.addProperty("success", false);
        result.addProperty("error", error);
        result.add("successfulFiles", successfulFiles);

        String json = GSON.toJson(result);
        LOG.warn("[UndoFileHandler] Sending batch error callback: " + json);

        ApplicationManager.getApplication().invokeLater(() -> {
            this.callJavaScript("onUndoAllFileResult", this.escapeJs(json));
        });
    }
}
