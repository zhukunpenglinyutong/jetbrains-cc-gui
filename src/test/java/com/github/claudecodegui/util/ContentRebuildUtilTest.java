package com.github.claudecodegui.util;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import static org.junit.Assert.assertEquals;

/** Keeps the status-panel diff from inventing where deleted text was. */
public class ContentRebuildUtilTest {
    /** An empty newString matches at index 0; the deleted text must not be pasted at the top. */
    @Test
    public void skipsDeletionsInsteadOfPastingThemAtTheTop() {
        JsonArray edits = new JsonArray();
        edits.add(edit("line2", "LINE2", false));
        edits.add(edit("console.log(x)\n", "", false));
        assertEquals("line1\nline2\nline4\n", ContentRebuildUtil.rebuildBeforeContent("line1\nLINE2\nline4\n", edits));
    }

    /** replace_all with an empty newString would otherwise insert the old text between every character. */
    @Test
    public void skipsReplaceAllDeletions() {
        JsonArray edits = new JsonArray();
        edits.add(edit("x", "", true));
        assertEquals("abc", ContentRebuildUtil.rebuildBeforeContent("abc", edits));
    }

    private static JsonObject edit(String oldString, String newString, boolean replaceAll) {
        JsonObject edit = new JsonObject();
        edit.addProperty("oldString", oldString);
        edit.addProperty("newString", newString);
        edit.addProperty("replaceAll", replaceAll);
        return edit;
    }
}
