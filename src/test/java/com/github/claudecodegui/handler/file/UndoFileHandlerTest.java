package com.github.claudecodegui.handler.file;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.util.FileChangeUndoPlan;
import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.editor.Document;
import com.intellij.openapi.fileEditor.FileDocumentManager;
import com.intellij.openapi.project.Project;
import com.intellij.openapi.util.Computable;
import com.intellij.openapi.vfs.VirtualFile;
import org.junit.Assume;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.nio.file.FileAlreadyExistsException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.Predicate;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

/** Exercises the real file restoration and project boundary without launching an IDE. */
public class UndoFileHandlerTest {
    /** Keeps filesystem fixtures isolated from project files. */
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    /** Holds a single undo target steady while the IDE work queue waits. */
    @Test
    public void remembersTheSubmittedDirectoryForDeferredUndo() throws Exception {
        this.assertQueuedUndoDirectory("undo_file_changes");
    }

    /** Holds batch undo targets steady while the IDE work queue waits. */
    @Test
    public void remembersTheSubmittedDirectoryForDeferredBatchUndo() throws Exception {
        this.assertQueuedUndoDirectory("undo_all_file_changes");
    }

    /** A batch always returns its request ID and restores valid files after a malformed entry. */
    @Test
    public void preservesTheBatchReceiptWhenOneEntryCannotBeParsed() throws Exception {
        this.assertQueuedUndoDirectory("undo_all_file_changes", false, new JsonObject(), false, true);
    }

    /** An absolute filesystem target can keep the browser's original relative receipt identity. */
    @Test
    public void preservesTheDiffReceiptWithoutRetargetingItsAbsoluteUndo() throws Exception {
        this.assertQueuedUndoDirectory("undo_file_changes", true);
    }

    /** Reject cannot rebuild a different baseline after the file changes while its Diff is open. */
    @Test
    public void refusesChangedContentsAfterOpeningNativeDiff() {
        JsonElement reviewed = JsonParser.parseString("\"reviewed\\n\"");
        UndoFileHandler.verifyReviewedContent("reviewed\r\n", reviewed);
        assertThrows(IllegalArgumentException.class, () -> UndoFileHandler.verifyReviewedContent("reviewed\nuser edit\n", reviewed));
        assertThrows(IllegalArgumentException.class, () -> UndoFileHandler.verifyReviewedContent("", JsonNull.INSTANCE));
        UndoFileHandler.verifyReviewedContent(null, JsonNull.INSTANCE);
    }

    /** A completed disk undo keeps the reviewed chat identity after a window starts showing another chat. */
    @Test
    public void preservesTheReviewedSessionOnUndoSuccess() throws Exception {
        JsonObject identity = new JsonObject();
        identity.addProperty("sessionId", "reviewed-chat");
        identity.addProperty("provider", "codex");
        identity.add("ledgerKeys", JsonParser.parseString("[\"reviewed-operation\"]"));
        this.assertQueuedUndoDirectory("undo_file_changes", true, identity, false);
    }

    /** Explicit null remains distinct from the older receipt shape without a session field. */
    @Test
    public void preservesAnExplicitUnboundSessionOnUndoSuccess() throws Exception {
        JsonObject identity = new JsonObject();
        identity.add("sessionId", JsonNull.INSTANCE);
        identity.addProperty("provider", "codex");
        identity.add("ledgerKeys", JsonParser.parseString("[\"reviewed-operation\"]"));
        this.assertQueuedUndoDirectory("undo_file_changes", true, identity, false);
    }

    /** Path validation errors retain the same origin and relative browser identity as successful receipts. */
    @Test
    public void preservesTheReviewedSessionOnUndoValidationFailure() throws Exception {
        JsonObject identity = new JsonObject();
        identity.addProperty("sessionId", "reviewed-chat");
        identity.addProperty("provider", "codex");
        identity.add("ledgerKeys", JsonParser.parseString("[\"reviewed-operation\"]"));
        this.assertQueuedUndoDirectory("undo_file_changes", true, identity, true);
    }

    /** Restores a relative rename source in the submitted directory without borrowing the new session cwd. */
    @Test
    public void keepsRelativeRenameMetadataInTheSubmittedDirectory() throws Exception {
        Path root = this.temporary.newFolder().toPath();
        Path first = Files.createDirectory(root.resolve("first"));
        Path second = Files.createDirectory(root.resolve("second"));
        Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                (proxy, method, args) -> "getBasePath".equals(method.getName()) ? root.toString() : null);
        HandlerContext context = new HandlerContext(project, null, null, null, null);
        ClaudeSession session = new ClaudeSession(null, null, null, null);
        session.setCwd(second.toString());
        context.setSession(session);
        UndoFileHandler handler = new UndoFileHandler(context);
        JsonArray operations = JsonParser.parseString("""
                [{"fileChangeKind":"update","moveFrom":"original.ts","oldString":"original\\n","newString":"edited\\n"}]
                """).getAsJsonArray();
        Method resolve = UndoFileHandler.class.getDeclaredMethod("resolveOperationPaths", JsonArray.class, String.class);
        resolve.setAccessible(true);
        JsonArray resolved = (JsonArray) resolve.invoke(handler, operations, first.toString());
        FileChangeUndoPlan plan = FileChangeUndoPlan.rebuild(first.resolve("renamed.ts").toString(), "edited\n", resolved);
        assertEquals(first.resolve("original.ts").toString(), plan.filePath());
        assertEquals("original\n", plan.content());
        assertEquals("original.ts", operations.get(0).getAsJsonObject().get("moveFrom").getAsString());

        JsonArray creation = JsonParser.parseString("""
                [{"ledgerKey":"write-1","fileChangeKind":"add","creationPath":"new.ts","oldString":"","newString":"text"}]
                """).getAsJsonArray();
        JsonArray frozen = (JsonArray) resolve.invoke(handler, creation, first.toString());
        assertEquals(first.resolve("new.ts").toString(), frozen.get(0).getAsJsonObject().get("creationPath").getAsString());
        assertEquals("new.ts", creation.get(0).getAsJsonObject().get("creationPath").getAsString());
    }

    @Test
    public void creationReceiptForLiteralBackslashCannotUndoAnIdenticalNestedFile() throws Exception {
        Assume.assumeTrue(java.io.File.separatorChar == '/');
        Path root = this.temporary.newFolder().toPath();
        Path created = Files.writeString(root.resolve("dir\\name.ts"), "same");
        Path nested = Files.writeString(Files.createDirectory(root.resolve("dir")).resolve("name.ts"), "same");
        JsonArray operations = JsonParser.parseString("""
                [{"fileChangeKind":"add","creationPath":"dir\\\\name.ts","oldString":"","newString":"same"}]
                """).getAsJsonArray();
        Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                (proxy, method, args) -> "getBasePath".equals(method.getName()) ? root.toString() : null);
        UndoFileHandler handler = new UndoFileHandler(new HandlerContext(project, null, null, null, null));
        Method resolve = UndoFileHandler.class.getDeclaredMethod("resolveOperationPaths", JsonArray.class, String.class);
        resolve.setAccessible(true);
        JsonArray frozen = (JsonArray) resolve.invoke(handler, operations, root.toString());
        assertThrows(IllegalArgumentException.class, () ->
                FileChangeUndoPlan.rebuildForReview(nested.toString(), Files.readString(nested), frozen, "A", false));
        assertNull(FileChangeUndoPlan.rebuildForReview(created.toString(), Files.readString(created), frozen, "A", false).content());

        // The disk paths are distinct, but IntelliJ normalizes both to the same VFS path.
        assertThrows(IllegalArgumentException.class, () ->
                handler.restoreNativeEdits(created.toString(), "A", frozen, null, false));
        assertEquals("same", Files.readString(created));
        assertEquals("same", Files.readString(nested));
    }

    private void assertQueuedUndoDirectory(String type) throws Exception {
        this.assertQueuedUndoDirectory(type, false);
    }

    private void assertQueuedUndoDirectory(String type, boolean receiptAlias) throws Exception {
        this.assertQueuedUndoDirectory(type, receiptAlias, new JsonObject(), false);
    }

    private void assertQueuedUndoDirectory(String type, boolean receiptAlias, JsonObject receiptIdentity, boolean invalidTarget) throws Exception {
        this.assertQueuedUndoDirectory(type, receiptAlias, receiptIdentity, invalidTarget, false);
    }

    private void assertQueuedUndoDirectory(String type, boolean receiptAlias, JsonObject receiptIdentity,
                                           boolean invalidTarget, boolean malformedFile) throws Exception {
        Path root = this.temporary.newFolder().toPath();
        Path first = Files.createDirectory(root.resolve("first"));
        Path second = Files.createDirectory(root.resolve("second"));
        Files.writeString(first.resolve("created.ts"), "submitted creation\n");
        Files.writeString(second.resolve("created.ts"), "other directory\n");
        List<Runnable> queued = new ArrayList<>();
        List<JsonObject> replies = new ArrayList<>();
        Application previous = ApplicationManager.getApplication();
        Application application = (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) queued.add((Runnable) args[0]);
                    if ("executeOnPooledThread".equals(method.getName())) queued.add((Runnable) args[0]);
                    return method.getReturnType() == boolean.class ? false : null;
                });
        ApplicationManager.setApplication(application);
        try {
            Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                    (proxy, method, args) -> "getBasePath".equals(method.getName()) ? root.toString() : null);
            HandlerContext context = new HandlerContext(project, null, null, null, new HandlerContext.JsCallback() {
                /** Captures the handler's actual completion receipt. */
                @Override
                public void callJavaScript(String name, String... args) {
                    replies.add(JsonParser.parseString(args[0]).getAsJsonObject());
                }

                /** Leaves result JSON unchanged in this non-browser receiver. */
                @Override
                public String escapeJs(String value) { return value; }
            });
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            session.setCwd(first.toString());
            context.setSession(session);
            UndoFileHandler handler = new UndoFileHandler(context) {
                @Override
                void restoreNativeEdits(String filePath, String status, JsonArray operations, JsonElement expectedContent,
                                        boolean legacyCreation) throws Exception {
                    // Replace only the IDE filesystem adapter; routing and queued resolution stay real.
                    Path file = Path.of(filePath);
                    FileChangeUndoPlan plan = FileChangeUndoPlan.rebuildForReview(filePath, Files.readString(file), operations, status, legacyCreation);
                    assertEquals("A", status);
                    assertNull(plan.content());
                    Files.delete(file);
                }
            };
            JsonObject fileRequest = new JsonObject();
            fileRequest.addProperty("filePath", invalidTarget ? root.getParent().resolve("outside.ts").toString()
                    : receiptAlias ? first.resolve("created.ts").toString() : "created.ts");
            fileRequest.addProperty("status", "A");
            fileRequest.add("operations", JsonParser.parseString("[{\"newString\":\"submitted creation\\n\"}]"));
            if (receiptAlias) fileRequest.addProperty("resultFilePath", "created.ts");
            for (var entry : receiptIdentity.entrySet()) fileRequest.add(entry.getKey(), entry.getValue().deepCopy());
            boolean batch = "undo_all_file_changes".equals(type);
            JsonObject request = fileRequest;
            if (batch) {
                JsonArray files = new JsonArray();
                if (malformedFile) {
                    files.add(JsonNull.INSTANCE);
                }
                files.add(fileRequest);
                request = new JsonObject();
                request.add("files", files);
            }
            if (!receiptAlias) {
                request.addProperty("requestId", "undo-original");
            }
            handler.handle(type, request.toString());
            assertEquals(1, queued.size());
            session.setCwd(second.toString());
            session.getState().setSessionId("other-chat");
            for (int index = 0; index < queued.size(); index++) queued.get(index).run();
            assertEquals(1, replies.size());
            assertEquals(!invalidTarget && !malformedFile, replies.get(0).get("success").getAsBoolean());
            if (!receiptAlias) {
                assertEquals("undo-original", replies.get(0).get("requestId").getAsString());
            }
            if (malformedFile) {
                assertEquals(JsonParser.parseString("[\"created.ts\"]"), replies.get(0).get("successfulFiles"));
            }
            if (!batch) {
                assertEquals("created.ts", replies.get(0).get("filePath").getAsString());
                assertEquals(receiptIdentity.has("sessionId"), replies.get(0).has("sessionId"));
                assertEquals(receiptIdentity.has("provider"), replies.get(0).has("provider"));
                assertEquals(receiptIdentity.has("ledgerKeys"), replies.get(0).has("ledgerKeys"));
                for (var entry : receiptIdentity.entrySet()) {
                    assertEquals(entry.getValue(), replies.get(0).get(entry.getKey()));
                }
            }
            assertEquals("Only the submitted creation may be undone", invalidTarget, Files.exists(first.resolve("created.ts")));
            assertEquals("other directory\n", Files.readString(second.resolve("created.ts")));
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }

    /** Recreates a deleted file with its complete baseline. */
    @Test
    public void restoresADeletedFileOnDisk() throws Exception {
        Path deleted = this.temporary.getRoot().toPath().resolve("nested/deleted.ts");
        this.restore(deleted, deleted, "original\n");
        assertEquals("original\n", Files.readString(deleted));
    }

    /** Restores a renamed file before removing its current path. */
    @Test
    public void movesTheBaselineBackOnDisk() throws Exception {
        Path root = this.temporary.getRoot().toPath();
        Path current = root.resolve("moved.ts");
        Path original = root.resolve("original.ts");
        Files.writeString(current, "edited\n");
        this.restore(current, original, "original\n");
        assertFalse(Files.exists(current));
        assertEquals("original\n", Files.readString(original));
    }

    /** An occupied source cannot be overwritten or cause the edited file to disappear. */
    @Test
    public void protectsAnOccupiedRenameSource() throws Exception {
        Path root = this.temporary.getRoot().toPath();
        Path current = root.resolve("moved.ts");
        Path original = root.resolve("original.ts");
        Files.writeString(current, "edited\n");
        Files.writeString(original, "user content\n");
        assertThrows(FileAlreadyExistsException.class, () -> this.restore(current, original, "baseline\n"));
        assertEquals("user content\n", Files.readString(original));
        assertEquals("edited\n", Files.readString(current));
    }

    @Test
    public void renameRollbackOnlyRemovesTheUnchangedFileItCreated() throws Exception {
        for (String change : List.of("unchanged", "edited", "replaced")) {
            Path root = this.temporary.newFolder(change).toPath();
            Path current = Files.writeString(root.resolve("moved.ts"), "edited");
            Path original = root.resolve("original.ts");
            Document document = (Document) Proxy.newProxyInstance(Document.class.getClassLoader(),
                    new Class<?>[]{Document.class}, (proxy, method, args) -> {
                        if (!"getImmutableCharSequence".equals(method.getName())) return null;
                        if (!Files.exists(original)) return "edited";
                        // The second check of the moved file runs after the source was restored.
                        if ("edited".equals(change)) Files.writeString(original, "external edit");
                        if ("replaced".equals(change)) {
                            Files.move(original, root.resolve("backup.ts"));
                            Files.writeString(original, "baseline");
                        }
                        return "unsaved edit";
                    });
            var snapshot = new UndoFileHandler.UndoSnapshot(Files.readAllBytes(current), document, "edited");
            assertThrows(IllegalArgumentException.class, () -> new UndoFileHandler(null)
                    .restoreFileBaseline(current, original, "baseline", StandardCharsets.UTF_8, snapshot));
            assertEquals("edited", Files.readString(current));
            boolean canIdentifyFiles = Files.readAttributes(current, BasicFileAttributes.class).fileKey() != null;
            if ("unchanged".equals(change) && canIdentifyFiles) {
                assertFalse(Files.exists(original));
            } else {
                assertEquals("edited".equals(change) ? "external edit" : "baseline", Files.readString(original));
            }
        }
    }

    /** A CLI write can change the disk while IntelliJ still exposes the reviewed editor text. */
    @Test
    public void refusesAnUndoAfterDiskOrEditorChanges() throws Exception {
        Path file = this.temporary.newFile("edited.ts").toPath();
        Files.writeString(file, "previous disk\n");
        StringBuilder editorText = new StringBuilder("reviewed buffer\n");
        Document document = (Document) Proxy.newProxyInstance(Document.class.getClassLoader(), new Class<?>[]{Document.class},
                (proxy, method, args) -> "getImmutableCharSequence".equals(method.getName()) ? editorText.toString() : null);
        var snapshot = new UndoFileHandler.UndoSnapshot(Files.readAllBytes(file), document, editorText.toString());
        assertThrows(IllegalArgumentException.class, () -> snapshot.verifyEditorBaseline(StandardCharsets.UTF_8));
        snapshot.verify(file);
        Files.writeString(file, "external edit\n");
        assertThrows(IllegalArgumentException.class, () -> snapshot.verify(file));
        Files.writeString(file, "previous disk\n");
        editorText.append("user edit\n");
        assertThrows(IllegalArgumentException.class, () -> snapshot.verify(file));
    }

    /** A BOM and CRLF on disk can represent the same text as the IDE buffer. */
    @Test
    public void acceptsSynchronizedEditorTextWithNormalizedSeparators() {
        Document document = (Document) Proxy.newProxyInstance(Document.class.getClassLoader(), new Class<?>[]{Document.class},
                (proxy, method, args) -> null);
        var snapshot = new UndoFileHandler.UndoSnapshot("\uFEFFedited\r\n".getBytes(StandardCharsets.UTF_8), document, "edited\n");
        snapshot.verifyEditorBaseline(StandardCharsets.UTF_8);
    }

    /** invokeAndWait wraps EDT failures; the refusal must arrive unwrapped so a rename restore rolls back. */
    @Test
    public void rethrowsEdtRefusalsUnwrapped() {
        Application application = (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeAndWait".equals(method.getName())) {
                        try {
                            ((Runnable) args[0]).run();
                        } catch (RuntimeException failure) {
                            throw new RuntimeException(failure);
                        }
                    }
                    return method.getReturnType() == boolean.class ? false : null;
                });
        IllegalArgumentException refusal = new IllegalArgumentException("changed");
        assertEquals(refusal, assertThrows(IllegalArgumentException.class,
                () -> UndoFileHandler.runOnEdt(application, () -> {
                    throw refusal;
                })));
    }

    /** An externally recreated file keeps its contents when undo tries to restore a deletion. */
    @Test
    public void protectsAFileRecreatedAfterTheUndoWasPlanned() throws Exception {
        Path file = this.temporary.newFile("recreated.ts").toPath();
        Files.writeString(file, "recreated\n");
        var snapshot = new UndoFileHandler.UndoSnapshot(null, null, null);
        assertThrows(IllegalArgumentException.class, () -> new UndoFileHandler(null)
                .restoreFileBaseline(file, file, "original\n", StandardCharsets.UTF_8, snapshot));
        assertEquals("recreated\n", Files.readString(file));
    }

    /** Resolves relative paths in the project and rejects traversal and directory targets. */
    @Test
    public void rejectsPathsOutsideTheProject() throws Exception {
        Path root = this.temporary.newFolder("project").toPath();
        Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                (proxy, method, args) -> "getBasePath".equals(method.getName()) ? root.toString() : null);
        HandlerContext context = new HandlerContext(project, null, null, null, null);
        UndoFileHandler handler = new UndoFileHandler(context);
        Method validate = UndoFileHandler.class.getDeclaredMethod("isValidFilePath", String.class);
        validate.setAccessible(true);
        assertTrue((boolean) validate.invoke(handler, "src/file.ts"));
        assertFalse((boolean) validate.invoke(handler, "../outside.ts"));
        assertFalse((boolean) validate.invoke(handler, root.toString()));
        JsonObject op = new JsonObject();
        op.addProperty("fileChangeKind", "update");
        op.addProperty("moveFrom", "../outside.ts");
        JsonArray operations = new JsonArray();
        operations.add(op);
        assertThrows(IllegalArgumentException.class,
                () -> handler.restoreNativeEdits("src/file.ts", "R", operations, null, false));
    }

    /** Undo runs on a pooled thread, where the platform asserts a read action around this lookup. */
    @Test
    public void readsTheDocumentInsideAReadAction() {
        AtomicBoolean inReadAction = new AtomicBoolean();
        List<Boolean> lookups = new ArrayList<>();
        FileDocumentManager documents = new RecordingDocumentManager(() -> lookups.add(inReadAction.get()));
        Application previous = ApplicationManager.getApplication();
        ApplicationManager.setApplication((Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("getService".equals(method.getName())) return documents;
                    if ("runReadAction".equals(method.getName()) && args[0] instanceof Computable<?> computable) {
                        inReadAction.set(true);
                        try {
                            return computable.compute();
                        } finally {
                            inReadAction.set(false);
                        }
                    }
                    return method.getReturnType() == boolean.class ? false : null;
                }));
        try {
            new UndoFileHandler(null).readDocument(null);
        } finally {
            ApplicationManager.setApplication(previous);
        }
        assertEquals(List.of(true), lookups);
    }

    private void restore(Path current, Path original, String content) throws Exception {
        byte[] diskContent = Files.exists(current) ? Files.readAllBytes(current) : null;
        new UndoFileHandler(null).restoreFileBaseline(current, original, content, StandardCharsets.UTF_8,
                new UndoFileHandler.UndoSnapshot(diskContent, null, null));
    }

    /** Reports each document lookup; the rest of the platform API is unused by this path. */
    private static final class RecordingDocumentManager extends FileDocumentManager {
        private final Runnable onLookup;

        private RecordingDocumentManager(Runnable onLookup) {
            this.onLookup = onLookup;
        }

        @Override public Document getDocument(VirtualFile file) {
            this.onLookup.run();
            return null;
        }

        @Override public Document getCachedDocument(VirtualFile file) { return null; }

        @Override public VirtualFile getFile(Document document) { return null; }

        @Override public void saveAllDocuments() { }

        @Override public void saveDocuments(Predicate<? super Document> filter) { }

        @Override public void saveDocument(Document document) { }

        @Override public void saveDocumentAsIs(Document document) { }

        @Override public Document[] getUnsavedDocuments() { return new Document[0]; }

        @Override public boolean isDocumentUnsaved(Document document) { return false; }

        @Override public boolean isFileModified(VirtualFile file) { return false; }

        @Override public boolean isPartialPreviewOfALargeFile(Document document) { return false; }

        @Override public void reloadFromDisk(Document document, Project project) { }

        @Override public String getLineSeparator(VirtualFile file, Project project) { return "\n"; }

        @Override public boolean requestWriting(Document document, Project project) { return true; }

        @Override public void reloadFiles(VirtualFile... files) { }
    }
}
