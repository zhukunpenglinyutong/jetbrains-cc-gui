package com.github.claudecodegui.handler.diff;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.util.FileChangeUndoPlan;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.Application;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.project.Project;
import org.junit.Assume;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.lang.reflect.Proxy;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CompletableFuture;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

/** Keeps a native diff's filesystem identities steady while its UI decision is pending. */
public class EditableDiffHandlerTest {
    /** Keeps both workspace directories separate from project files. */
    @Rule
    public TemporaryFolder temporary = new TemporaryFolder();

    /** A directory selection cannot retarget relative rename metadata before the diff opens. */
    @Test
    public void freezesRelativeRenameBeforeTheDiffWaitsOnTheEdt() throws Exception {
        this.assertNativeDecisionKeepsItsDirectory(true);
    }

    /** Reject still targets the opened file and retains its original browser receipt path. */
    @Test
    public void rejectsTheOpenedFileAfterTheWorkingDirectoryChanges() throws Exception {
        this.assertNativeDecisionKeepsItsDirectory(false);
    }

    /** A late rejection belongs to the reviewed chat rather than the chat now visible in its window. */
    @Test
    public void keepsTheReviewedChatWithItsUndoSubmission() throws Exception {
        this.assertNativeDecisionKeepsItsDirectory(false, true, "reviewed-chat");
    }

    /** An explicitly unbound review cannot borrow the subsequently opened chat identity. */
    @Test
    public void keepsAnExplicitUnboundChatWithItsUndoSubmission() throws Exception {
        this.assertNativeDecisionKeepsItsDirectory(false, true, null);
    }

    /** An accepted diff retains the reviewed chat after the window selects another chat. */
    @Test
    public void keepsTheReviewedChatWithItsApplyReceipt() throws Exception {
        this.assertNativeApplyKeepsItsOrigin("reviewed-chat", false, null, "");
    }

    /** An unbound accepted diff remains explicitly unbound in its browser receipt. */
    @Test
    public void keepsAnExplicitUnboundChatWithItsApplyReceipt() throws Exception {
        this.assertNativeApplyKeepsItsOrigin(null, false, null, "");
    }

    /** A failed apply retains its origin without claiming that the file was reviewed. */
    @Test
    public void keepsTheReviewedChatWithItsFailedApplyReceipt() throws Exception {
        this.assertNativeApplyKeepsItsOrigin("reviewed-chat", true, null, "");
    }

    /** Accepting an unchanged proposal keeps later edits in the real file. */
    @Test
    public void acceptsAnUnchangedProposalWithoutOverwritingLaterEdits() throws Exception {
        this.assertNativeApplyKeepsItsOrigin("reviewed-chat", false, "reviewed\n", "reviewed\n");
    }

    /** Applying an edited deletion diff cannot overwrite a file created after review opened. */
    @Test
    public void refusesToOverwriteAFileRecreatedAfterReviewOpened() throws Exception {
        this.assertNativeApplyKeepsItsOrigin("reviewed-chat", false, null, "recreate in diff\n");
    }

    /** Writing an edited proposal refuses a disk change even if the editor text could be stale. */
    @Test
    public void refusesAnEditedProposalAfterTheDiskVersionChanges() throws Exception {
        this.assertNativeApplyKeepsItsOrigin("reviewed-chat", false, "reviewed\n", "typed in diff\n");
    }

    /** Text review accepts the shown snapshot without writing over later edits. */
    @Test
    public void acceptsATextReviewWithoutOverwritingLaterEdits() throws Exception {
        this.assertDecisionKeepsItsOrigin("reviewed-chat", false, "reviewed\n", "reviewed\n", false, false);
    }

    /** Rejecting a text review cannot replace a later edit with the old baseline. */
    @Test
    public void refusesToRejectATextReviewAfterTheDiskChanges() throws Exception {
        this.assertDecisionKeepsItsOrigin(null, false, "reviewed\n", null, false, true);
    }

    /** A writable text diff needs a baseline that can reverse every captured operation. */
    @Test
    public void refusesAPartiallyReversibleTextReview() {
        JsonArray operations = JsonParser.parseString("""
                [{"oldString":"first old","newString":"first new"},{"oldString":"second old","newString":"second new"}]
                """).getAsJsonArray();
        assertEquals("first old\nsecond old",
                FileChangeUndoPlan.rebuildForReview("edited.ts", "first new\nsecond new", operations, "M", false).content());
        assertThrows(IllegalArgumentException.class,
                () -> FileChangeUndoPlan.rebuildForReview("edited.ts", "first new\nuser edit", operations, "M", false));
    }

    /** A separator-only difference between the reviewed snapshot and the loaded document is not an edit. */
    @Test
    public void treatsLineSeparatorOnlyDifferencesAsUnchanged() {
        assertTrue(EditableDiffHandler.sameReviewedContent("one\ntwo\n", "one\r\ntwo\r\n"));
        assertTrue(EditableDiffHandler.sameReviewedContent("one\r\ntwo\r\n", "one\ntwo\n"));
        assertFalse(EditableDiffHandler.sameReviewedContent("one\ntwo\n", "one\nthree\n"));
    }

    /** The VFS adds a file's BOM on save, so text decoded from disk must not carry a second one. */
    @Test
    public void dropsTheDecodedBomBeforeSavingADocument() {
        assertEquals("one\ntwo\n", EditableDiffHandler.documentText("\uFEFFone\r\ntwo\r\n"));
        assertEquals("one\n", EditableDiffHandler.documentText("one\n"));
    }

    /** A diff that cannot open on a disposed project cannot initiate undo. */
    @Test
    public void dismissesAnEditableDiffWhenItsProjectDisposed() {
        Project disposed = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                (proxy, method, args) -> "isDisposed".equals(method.getName()));
        InteractiveDiffRequest request = InteractiveDiffRequest.forModifiedFile("example.ts", "before", "after", "Edit");
        assertTrue(InteractiveDiffManager.showInteractiveDiff(disposed, request).join().isDismissed());
    }

    /** A row undo refuses still shows what the tool recorded, one edit after another. */
    @Test
    public void joinsTheRecordedEditsForTheReadOnlyView() {
        JsonArray operations = JsonParser.parseString("""
                [{"oldString":"first old","newString":"first new"},{"newString":"second new"},{"oldString":"third old"}]
                """).getAsJsonArray();
        assertEquals("first old\nthird old", EditableDiffHandler.joinRecordedText(operations, "oldString"));
        assertEquals("first new\nsecond new", EditableDiffHandler.joinRecordedText(operations, "newString"));
    }

    @Test
    public void showsOnlyRecordedEditsForLiteralBackslashesOnPosix() {
        Assume.assumeTrue(java.io.File.separatorChar == '/');
        List<String> shown = new ArrayList<>();
        EditableDiffHandler handler = new EditableDiffHandler(null, new Gson(), null, null) {
            @Override
            void showRecordedEdits(String filePath, JsonArray operations, String refusal) {
                shown.add(filePath);
            }
        };
        String path = "/project/dir\\name.ts";
        JsonArray operations = JsonParser.parseString("""
                [{"fileChangeKind":"add","oldString":"","newString":"created"}]
                """).getAsJsonArray();
        handler.showEditableDiff(path, path, operations, "A", true, new JsonObject());
        assertEquals(List.of(path), shown);
    }

    /** A change outside the project opens read-only, because its diff has no write boundary to apply against. */
    @Test
    public void showsOutsideProjectChangesReadOnly() throws Exception {
        Path root = this.temporary.newFolder().toPath();
        Path projectRoot = Files.createDirectory(root.resolve("project"));
        Path outside = Files.createDirectory(root.resolve("outside"));
        Path edited = outside.resolve("notes.md");
        Files.writeString(edited, "after\n");
        List<Runnable> queued = new ArrayList<>();
        List<JsonObject> receipts = new ArrayList<>();
        List<String> shown = new ArrayList<>();
        Application previous = ApplicationManager.getApplication();
        Application application = (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) queued.add((Runnable) args[0]);
                    return method.getReturnType() == boolean.class ? false : null;
                });
        ApplicationManager.setApplication(application);
        try {
            Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                    (proxy, method, args) -> "getBasePath".equals(method.getName()) ? projectRoot.toString() : null);
            HandlerContext context = new HandlerContext(project, null, null, null, null);
            DiffBrowserBridge bridge = new DiffBrowserBridge(context, new Gson()) {
                /** Keeps the legacy receipt visible to the same collector. */
                @Override
                public void sendDiffResult(String filePath, String action, String content, String error) {
                    this.sendDiffResult(filePath, action, content, error, null);
                }

                /** Records any decision the review would have offered for an outside-project edit. */
                @Override
                public void sendDiffResult(String filePath, String action, String content, String error, JsonObject origin) {
                    receipts.add(origin == null ? new JsonObject() : origin);
                }
            };
            EditableDiffHandler handler = new EditableDiffHandler(context, new Gson(), bridge, new DiffFileOperations(context)) {
                /** The writable diff must not open where its result cannot be written back. */
                @Override
                void showEditableDiff(String filePath, String requestedPath, JsonArray operations, String status,
                                      boolean nativePatch, JsonObject reviewOrigin) {
                    throw new AssertionError("Outside-project edits must open read-only: " + filePath);
                }

                /** Only the external diff UI is replaced; the routing under test stays real. */
                @Override
                void showReadOnlyDiff(String filePath, JsonArray operations, String status, boolean nativePatch) {
                    shown.add(filePath);
                }
            };
            JsonObject operation = new JsonObject();
            operation.addProperty("oldString", "before\n");
            operation.addProperty("newString", "after\n");
            JsonArray operations = new JsonArray();
            operations.add(operation);
            JsonObject request = new JsonObject();
            request.addProperty("filePath", edited.toString());
            request.addProperty("status", "M");
            request.add("operations", operations);

            handler.handle("show_editable_diff", request.toString());

            assertEquals(1, queued.size());
            queued.remove(0).run();
            assertEquals(List.of(edited.toString()), shown);
            assertTrue("A read-only review offers no decision", receipts.isEmpty());
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }

    private void assertNativeApplyKeepsItsOrigin(String originalSessionId, boolean failWrite, String reviewedContent,
                                                 String proposal) throws Exception {
        this.assertDecisionKeepsItsOrigin(originalSessionId, failWrite, reviewedContent, proposal, true, false);
    }

    private void assertDecisionKeepsItsOrigin(String originalSessionId, boolean failWrite, String reviewedContent,
                                              String proposal, boolean useNativePatch, boolean reject) throws Exception {
        Path root = this.temporary.newFolder().toPath();
        Path first = Files.createDirectory(root.resolve("first"));
        String requestedPath = useNativePatch ? "deleted.ts" : "edited.ts";
        Path reviewedPath = first.resolve(requestedPath);
        Path second = Files.createDirectory(root.resolve("second"));
        Path secondTarget = second.resolve(requestedPath);
        Files.writeString(secondTarget, "other chat\n");
        if (reviewedContent != null) {
            Files.writeString(reviewedPath, reviewedContent);
        }
        List<Runnable> queued = new ArrayList<>();
        List<JsonObject> receipts = new ArrayList<>();
        Application previous = ApplicationManager.getApplication();
        Application application = (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) queued.add((Runnable) args[0]);
                    return method.getReturnType() == boolean.class ? false : null;
                });
        ApplicationManager.setApplication(application);
        try {
            Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                    (proxy, method, args) -> switch (method.getName()) {
                        case "getBasePath" -> root.toString();
                        case "isDisposed" -> false;
                        default -> null;
                    });
            HandlerContext context = new HandlerContext(project, null, null, null, null);
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            session.setCwd(first.toString());
            session.getState().setSessionId(originalSessionId);
            String provider = useNativePatch ? "codex" : "claude";
            session.getState().setProvider(provider);
            context.setSession(session);
            DiffBrowserBridge bridge = new DiffBrowserBridge(context, new Gson()) {
                /** Records the legacy receipt so the origin regression exercises the old path too. */
                @Override
                public void sendDiffResult(String filePath, String action, String content, String error) {
                    this.sendDiffResult(filePath, action, content, error, null);
                }

                /** Captures the browser boundary while keeping the native decision routing real. */
                @Override
                public void sendDiffResult(String filePath, String action, String content, String error, JsonObject origin) {
                    JsonObject receipt = origin == null ? new JsonObject() : origin.deepCopy();
                    receipt.addProperty("filePath", filePath);
                    receipt.addProperty("action", action);
                    if (error != null) receipt.addProperty("error", error);
                    receipts.add(receipt);
                }
            };
            DiffFileOperations files = new DiffFileOperations(context) {
                private int validations;

                /** Lets the initial review open, then exercises the actual apply failure callback. */
                @Override
                public boolean isPathWithinProject(String filePath) {
                    return !failWrite || ++this.validations == 1;
                }
            };
            CompletableFuture<DiffResult> decision = new CompletableFuture<>();
            EditableDiffHandler handler = new EditableDiffHandler(context, new Gson(), bridge, files) {
                @Override
                void showEditableDiff(String filePath, String requestedPath, JsonArray operations, String status,
                                      boolean nativePatch, JsonObject origin) {
                    assertEquals(reviewedPath.toString(), filePath);
                    var snapshot = reviewedContent == null ? null
                            : new EditableDiffHandler.ReviewedFile(reviewedContent, reviewedContent, StandardCharsets.UTF_8);
                    assertEquals(useNativePatch, nativePatch);
                    if (nativePatch) {
                        decision.thenAccept(result -> this.handleNativeDiffResult(result, filePath, requestedPath,
                                operations, status, origin, snapshot));
                    } else {
                        var textDiff = new EditableDiffHandler.ContentSnapshot("original\n", reviewedContent, false, snapshot);
                        decision.thenAccept(result -> this.handleTextDiffResult(result, filePath, requestedPath, textDiff, origin));
                    }
                }
            };
            String request = useNativePatch ? """
                    {"filePath":"deleted.ts","status":"D","operations":[
                     {"fileChangeKind":"delete","oldString":"old\\n","ledgerKey":"reviewed-deletion"}]}
                    """ : """
                    {"filePath":"edited.ts","status":"M","transcriptIdentity":"open-transcript","operations":[
                     {"oldString":"original\\n","newString":"reviewed\\n","editKey":"reviewed-text"}]}
                    """;
            handler.handle("show_editable_diff", request);
            queued.remove(0).run();
            ClaudeSession current = new ClaudeSession(null, null, null, null);
            current.setCwd(second.toString());
            current.getState().setSessionId("other-chat");
            context.setSession(current);
            Files.writeString(reviewedPath, "later edit\n");
            decision.complete(reject ? DiffResult.reject() : DiffResult.apply(proposal));
            queued.remove(0).run();
            assertEquals(1, receipts.size());
            JsonObject receipt = receipts.get(0);
            assertTrue("Apply must retain an explicit source chat", receipt.has("sessionId"));
            assertEquals(originalSessionId, receipt.get("sessionId").isJsonNull() ? null : receipt.get("sessionId").getAsString());
            assertEquals(provider, receipt.get("provider").getAsString());
            assertEquals(JsonParser.parseString(useNativePatch ? "[\"reviewed-deletion\"]" : "[\"reviewed-text\"]"), receipt.get("ledgerKeys"));
            if (!useNativePatch) {
                assertEquals("open-transcript", receipt.get("transcriptIdentity").getAsString());
            }
            assertEquals(requestedPath, receipt.get("filePath").getAsString());
            assertEquals(reject ? "REJECT" : "APPLY", receipt.get("action").getAsString());
            assertEquals(reject || failWrite || !EditableDiffHandler.sameReviewedContent(reviewedContent, proposal), receipt.has("error"));
            assertEquals("later edit\n", Files.readString(reviewedPath));
            assertEquals("other chat\n", Files.readString(secondTarget));
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }

    private void assertNativeDecisionKeepsItsDirectory(boolean switchBeforeOpening) throws Exception {
        this.assertNativeDecisionKeepsItsDirectory(switchBeforeOpening, false, null);
    }

    private void assertNativeDecisionKeepsItsDirectory(boolean switchBeforeOpening, boolean inspectSession, String originalSessionId)
            throws Exception {
        Path root = this.temporary.newFolder().toPath();
        Path first = Files.createDirectory(root.resolve("first"));
        Path second = Files.createDirectory(root.resolve("second"));
        Files.writeString(first.resolve("renamed.ts"), "edited\n");
        Files.writeString(second.resolve("renamed.ts"), "edited\n");
        List<Runnable> queued = new ArrayList<>();
        Application previous = ApplicationManager.getApplication();
        Application application = (Application) Proxy.newProxyInstance(Application.class.getClassLoader(),
                new Class<?>[]{Application.class}, (proxy, method, args) -> {
                    if ("invokeLater".equals(method.getName())) queued.add((Runnable) args[0]);
                    return method.getReturnType() == boolean.class ? false : null;
                });
        ApplicationManager.setApplication(application);
        try {
            Project project = (Project) Proxy.newProxyInstance(Project.class.getClassLoader(), new Class<?>[]{Project.class},
                    (proxy, method, args) -> switch (method.getName()) {
                        case "getBasePath" -> root.toString();
                        case "isDisposed" -> false;
                        default -> null;
                    });
            HandlerContext context = new HandlerContext(project, null, null, null, null);
            ClaudeSession session = new ClaudeSession(null, null, null, null);
            session.setCwd(first.toString());
            session.getState().setSessionId(originalSessionId);
            session.getState().setProvider("codex");
            context.setSession(session);
            List<JsonObject> undos = new ArrayList<>();
            CompletableFuture<DiffResult> decision = new CompletableFuture<>();
            List<JsonArray> shownOperations = new ArrayList<>();
            EditableDiffHandler handler = new EditableDiffHandler(context, new Gson(),
                    new DiffBrowserBridge(context, new Gson()), new DiffFileOperations(context), undos::add) {
                @Override
                void showEditableDiff(String filePath, String requestedPath, JsonArray operations, String status,
                                      boolean nativePatch, JsonObject reviewOrigin) {
                    // Only the external diff UI is replaced; routing, capture and decision submission stay real.
                    assertTrue(nativePatch);
                    assertEquals(first.resolve("renamed.ts").toString(), filePath);
                    shownOperations.add(operations);
                    decision.thenAccept(result -> this.handleNativeDiffResult(result, filePath, requestedPath,
                            operations, status, reviewOrigin, new EditableDiffHandler.ReviewedFile("edited\n", "edited\n", StandardCharsets.UTF_8)));
                }
            };
            JsonObject request = JsonParser.parseString("""
                    {"filePath":"renamed.ts","status":"R","operations":[
                     {"fileChangeKind":"update","moveFrom":"original.ts","oldString":"original\\n","newString":"middle\\n","ledgerKey":"reviewed-operation"},
                     {"fileChangeKind":"update","oldString":"middle\\n","newString":"edited\\n","ledgerKey":"reviewed-operation"}]}
                    """).getAsJsonObject();
            handler.handle("show_editable_diff", request.toString());
            assertEquals(1, queued.size());
            if (switchBeforeOpening) session.setCwd(second.toString());
            queued.remove(0).run();
            if (switchBeforeOpening) {
                assertEquals(first.resolve("original.ts").toString(),
                        shownOperations.get(0).get(0).getAsJsonObject().get("moveFrom").getAsString());
            }
            session.setCwd(second.toString());
            if (inspectSession) {
                ClaudeSession current = new ClaudeSession(null, null, null, null);
                current.getState().setSessionId("other-chat");
                current.setCwd(second.toString());
                context.setSession(current);
            }
            decision.complete(DiffResult.reject());
            assertEquals(1, undos.size());
            JsonObject undo = undos.get(0);
            assertEquals(first.resolve("renamed.ts").toString(), undo.get("filePath").getAsString());
            assertEquals("renamed.ts", undo.get("resultFilePath").getAsString());
            assertEquals("edited\n", undo.get("expectedContent").getAsString());
            if (inspectSession) {
                assertTrue("The review must preserve an explicit origin, including null", undo.has("sessionId"));
                assertEquals(originalSessionId, undo.get("sessionId").isJsonNull() ? null : undo.get("sessionId").getAsString());
                assertEquals("codex", undo.get("provider").getAsString());
                assertEquals(JsonParser.parseString("[\"reviewed-operation\"]"), undo.get("ledgerKeys"));
            }
            FileChangeUndoPlan restored = FileChangeUndoPlan.rebuild(undo.get("filePath").getAsString(), "edited\n",
                    undo.getAsJsonArray("operations"));
            assertEquals(first.resolve("original.ts").toString(), restored.filePath());
            assertEquals("original\n", restored.content());
            assertEquals("original.ts", request.getAsJsonArray("operations").get(0).getAsJsonObject().get("moveFrom").getAsString());
            assertEquals("edited\n", Files.readString(second.resolve("renamed.ts")));
        } finally {
            ApplicationManager.setApplication(previous);
        }
    }
}
