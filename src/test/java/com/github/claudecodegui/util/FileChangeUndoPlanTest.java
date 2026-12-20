package com.github.claudecodegui.util;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

/** Verifies that undo rebuilds the baseline before touching the filesystem. */
public class FileChangeUndoPlanTest {
    /** Restores pure deletions at their recorded line instead of skipping them. */
    @Test
    public void restoresDeletedLinesAtTheRightPosition() {
        JsonArray ops = ops(update("@@ -2 +1,0 @@\n-removed", "removed", ""));
        assertEquals("first\nremoved\nlast\n", FileChangeUndoPlan.rebuild("file", "first\nlast\n", ops).content());
    }

    /** Reverses multiple hunks from the bottom so earlier line offsets stay valid. */
    @Test
    public void unwindsMultipleHunks() {
        JsonArray ops = ops(update("@@ -1 +1,2 @@\n-old\n+new\n+extra", "old", "new\nextra"),
                update("@@ -4 +5 @@\n-last\n+end", "last", "end"));
        assertEquals("old\na\nb\nlast\n", FileChangeUndoPlan.rebuild("file", "new\nextra\na\nb\nend\n", ops).content());
    }

    /** Uses context for raw patches without line numbers and refuses ambiguous matches. */
    @Test
    public void locatesRawHunksWithoutGuessing() {
        JsonArray ops = ops(update("@@\n anchor\n-old\n+new\n tail", "anchor\nold\ntail", "anchor\nnew\ntail"));
        assertEquals("head\nanchor\nold\ntail\n", FileChangeUndoPlan.rebuild("file", "head\nanchor\nnew\ntail\n", ops).content());
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file",
                "anchor\nnew\ntail\nanchor\nnew\ntail\n", ops));
    }

    /** Moves the baseline back through a rename and restores a deleted file. */
    @Test
    public void restoresRenameThenDeletion() {
        JsonObject moved = update("@@ -1 +1 @@\n-before\n+after", "before", "after");
        moved.addProperty("moveFrom", "original.ts");
        JsonArray ops = ops(moved, change("delete", "after\n", ""));
        FileChangeUndoPlan plan = FileChangeUndoPlan.rebuild("moved.ts", null, ops);
        assertEquals("original.ts", plan.filePath());
        assertEquals("before\n", plan.content());
    }

    /** An added then renamed file has no pre-session file to restore. */
    @Test
    public void removesAddedThenRenamedFile() {
        JsonObject moved = update("@@ -1 +1 @@\n-one\n+two", "one", "two");
        moved.addProperty("moveFrom", "original.ts");
        assertNull(FileChangeUndoPlan.rebuild("moved.ts", "two\n", ops(change("add", "", "one\n"), moved)).content());
    }

    /** Never overwrites a file whose current content no longer matches the tool outcome. */
    @Test
    public void refusesDivergedContent() {
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "user edit\n",
                ops(update("@@ -1 +1 @@\n-old\n+new", "old", "new"))));
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "user edit\n",
                ops(change("add", "", "created\n"))));
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "recreated\n",
                ops(change("delete", "deleted\n", ""))));
        JsonObject unknown = change("delete", "", "");
        unknown.addProperty("oldStringKnown", false);
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", null, ops(unknown)));
    }

    @Test
    public void requiresTheRecordedCreationPathBeforeDeletingAReviewedFile() {
        JsonObject write = change("add", "", "same content");
        write.addProperty("toolName", "write");
        write.addProperty("toolUseId", "tool-1");
        write.addProperty("ledgerKey", "reviewed-write");
        assertThrows(IllegalArgumentException.class,
                () -> FileChangeUndoPlan.rebuildForReview("b.txt", "same content", ops(write), "A", false));
        write.addProperty("creationPath", "a.txt");
        assertThrows(IllegalArgumentException.class,
                () -> FileChangeUndoPlan.rebuildForReview("b.txt", "same content", ops(write), "A", false));
        assertNull(FileChangeUndoPlan.rebuildForReview("a.txt", "same content", ops(write), "A", false).content());
    }

    /** Undo of a legacy creation verifies all reviewed edits before removing the file. */
    @Test
    public void verifiesTheContentsOfALegacyCreation() {
        JsonObject write = new JsonObject();
        write.addProperty("newString", "created\r\n");
        JsonArray operations = ops(write, change("update", "created\r\n", "reviewed\r\n"));
        assertNull(FileChangeUndoPlan.rebuildForReview("file", "reviewed\n", operations, "A", true).content());
        assertThrows(IllegalArgumentException.class,
                () -> FileChangeUndoPlan.rebuildForReview("file", "reviewed\nlater edit\n", operations, "A", true));
        assertFalse(write.has("fileChangeKind"));
        write.addProperty("oldString", "existing text");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuildForReview("file", "reviewed\n", operations, "A", true));
    }

    /** A cross-session modification does not authorize deletion even when the original creation matches. */
    @Test
    public void preservesAnAdditionDowngradedToModified() {
        JsonArray operations = ops(change("add", "", "created\n"));
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuildForReview("file", "created\n", operations, "M", false));
        assertNull(FileChangeUndoPlan.rebuildForReview("file", "created\n", operations, "A", false).content());
    }

    /** Undoing a creation whose file was already removed elsewhere succeeds as a no-op. */
    @Test
    public void treatsAnAlreadyAbsentCreationAsUndone() {
        assertNull(FileChangeUndoPlan.rebuildForReview("file", null, ops(change("add", "", "created\n")), "A", false).content());
        JsonObject unrecorded = change("add", "", "");
        unrecorded.remove("newString");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuildForReview("file", null, ops(unrecorded), "A", false));
    }

    /** Requires a recorded body while allowing a genuinely empty file to be undone. */
    @Test
    public void distinguishesEmptyFilesFromMissingCreationAndDeletionRecords() {
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuildForReview("file", "", new JsonArray(), "A", true));
        JsonObject add = change("add", "", "");
        assertNull(FileChangeUndoPlan.rebuild("file", "", ops(add)).content());
        add.remove("newString");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "", ops(add)));

        JsonObject delete = change("delete", "", "");
        assertEquals("", FileChangeUndoPlan.rebuild("file", null, ops(delete)).content());
        delete.remove("oldString");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", null, ops(delete)));
    }

    /** An edit whose replaced text went unrecorded must not write a guess back, with or without a kind. */
    @Test
    public void refusesEditsWhoseReplacedTextWasNotRecorded() {
        JsonObject overwrite = change("update", "", "after\n");
        overwrite.addProperty("oldStringKnown", false);
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "after\n", ops(overwrite)));
        JsonObject caseInsensitive = new JsonObject();
        caseInsensitive.addProperty("oldString", "foo");
        caseInsensitive.addProperty("newString", "bar");
        caseInsensitive.addProperty("oldStringKnown", false);
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "bar\n", ops(caseInsensitive)));
        JsonObject unlocatedAdd = change("add", "", "created\n");
        unlocatedAdd.addProperty("oldStringKnown", false);
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "created\n", ops(unlocatedAdd)));
    }

    /** A legacy write records no prior content, so reversing it could only blank the file. */
    @Test
    public void refusesToBlankAFileWhenReversingALegacyWrite() {
        JsonObject write = new JsonObject();
        write.addProperty("toolName", "Write");
        write.addProperty("oldString", "");
        write.addProperty("newString", "Y\n");
        JsonObject patch = update("@@\n-Y\n+Z", "Y", "Z");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "Z\n", ops(write, patch)));
    }

    /** Preserves missing final newlines instead of silently changing file bytes. */
    @Test
    public void respectsEndOfFileMarkers() {
        JsonObject op = update("@@ -1 +1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file", "old", "new");
        assertEquals("old", FileChangeUndoPlan.rebuild("file", "new", ops(op)).content());
    }

    /** Legacy replacements fail visibly if they no longer apply. */
    @Test
    public void validatesLegacyReplacements() {
        JsonObject legacy = new JsonObject();
        legacy.addProperty("oldString", "before");
        legacy.addProperty("newString", "after");
        assertEquals("before\n", FileChangeUndoPlan.rebuild("file", "after\n", ops(legacy)).content());
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "different\n", ops(legacy)));
    }

    /** A patch-less replacement refuses to guess between duplicate occurrences. */
    @Test
    public void refusesAmbiguousLegacyReplacement() {
        JsonObject legacy = change("update", "old", "new");
        legacy.remove("patch");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file",
                "new\nkeep\nnew\n", ops(legacy)));
        JsonObject replaceAll = change("update", "old", "new");
        replaceAll.addProperty("replaceAll", true);
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "new\nkeep\nnew\n", ops(replaceAll)));
        assertEquals("old\n", FileChangeUndoPlan.rebuild("file", "new\n", ops(replaceAll)).content());
    }

    /** Mixed line endings must not make two matching replacements look unique. */
    @Test
    public void comparesAllReplacementLocationsWithNormalizedSeparators() {
        JsonObject edit = change("update", "first\nold", "first\nnew");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file",
                "first\r\nnew\r\nuntouched\nfirst\nnew\n", ops(edit)));
        assertEquals("first\r\nold\r\nuntouched\n", FileChangeUndoPlan.rebuild("file",
                "first\r\nnew\r\nuntouched\n", ops(edit)).content());
    }

    /** An explicit insertion can be reversed, while missing original text cannot. */
    @Test
    public void distinguishesMissingOriginalTextFromAnExplicitInsertion() {
        JsonObject edit = change("update", "", "added");
        assertEquals("prefix  suffix", FileChangeUndoPlan.rebuild("file", "prefix added suffix", ops(edit)).content());
        edit.remove("oldString");
        assertThrows(IllegalArgumentException.class, () -> FileChangeUndoPlan.rebuild("file", "prefix added suffix", ops(edit)));
    }

    private static JsonArray ops(JsonObject... operations) {
        JsonArray result = new JsonArray();
        for (JsonObject operation : operations) result.add(operation);
        return result;
    }

    private static JsonObject update(String patch, String before, String after) {
        JsonObject op = change("update", before, after);
        op.addProperty("patch", patch);
        return op;
    }

    private static JsonObject change(String kind, String before, String after) {
        JsonObject op = new JsonObject();
        op.addProperty("fileChangeKind", kind);
        op.addProperty("oldString", before);
        op.addProperty("newString", after);
        return op;
    }
}
