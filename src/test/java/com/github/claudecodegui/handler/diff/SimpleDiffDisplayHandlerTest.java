package com.github.claudecodegui.handler.diff;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;

/** Keeps the combined edit-group diff from showing a guessed "before" side. */
public class SimpleDiffDisplayHandlerTest {
    /** Reverses every edit of the batch so all of them land in one whole-file diff. */
    @Test
    public void rebuildsTheFileBeforeTheBatch() {
        SimpleDiffDisplayHandler.DiffSides sides = SimpleDiffDisplayHandler.multiEditDiffSides("f",
                "one\nTWO\nthree\nFOUR\n", edits(edit("two", "TWO"), edit("four", "FOUR")));
        assertEquals("one\ntwo\nthree\nfour\n", sides.before());
        assertEquals("one\nTWO\nthree\nFOUR\n", sides.after());
    }

    /** Matches CRLF files against the LF strings the model sent. */
    @Test
    public void rebuildsCrlfFiles() {
        SimpleDiffDisplayHandler.DiffSides sides = SimpleDiffDisplayHandler.multiEditDiffSides("f",
                "a\r\nB\r\nc\r\nD\r\n", edits(edit("b\nc", "B\nc"), edit("d", "D")));
        assertEquals("a\nb\nc\nd\n", sides.before());
    }

    /** A pure deletion has no location in the file, so it must not be pasted at the top. */
    @Test
    public void showsTheEditsAloneWhenADeletionCannotBePlaced() {
        SimpleDiffDisplayHandler.DiffSides sides = SimpleDiffDisplayHandler.multiEditDiffSides("f",
                "line1\nLINE2\nline4\n", edits(edit("line2", "LINE2"), edit("console.log(x)\n", "")));
        assertEquals("line2\nconsole.log(x)\n", sides.before());
        assertEquals("LINE2\n", sides.after());
    }

    /** A replacement that occurs twice could be reversed at the wrong spot. */
    @Test
    public void showsTheEditsAloneWhenAReplacementRepeats() {
        SimpleDiffDisplayHandler.DiffSides sides = SimpleDiffDisplayHandler.multiEditDiffSides("f",
                "return b;\nx\nreturn b;\n", edits(edit("return a;", "return b;"), edit("y", "x")));
        assertEquals("return a;\ny", sides.before());
        assertEquals("return b;\nx", sides.after());
    }

    /** A file that is gone still shows what the batch changed. */
    @Test
    public void showsTheEditsAloneWhenTheFileIsMissing() {
        SimpleDiffDisplayHandler.DiffSides sides = SimpleDiffDisplayHandler.multiEditDiffSides("f",
                null, edits(edit("a", "b"), edit("c", "d")));
        assertEquals("a\nc", sides.before());
        assertEquals("b\nd", sides.after());
    }

    private static JsonArray edits(JsonObject... edits) {
        JsonArray array = new JsonArray();
        for (JsonObject edit : edits) {
            array.add(edit);
        }
        return array;
    }

    private static JsonObject edit(String oldString, String newString) {
        JsonObject edit = new JsonObject();
        edit.addProperty("oldString", oldString);
        edit.addProperty("newString", newString);
        return edit;
    }
}
