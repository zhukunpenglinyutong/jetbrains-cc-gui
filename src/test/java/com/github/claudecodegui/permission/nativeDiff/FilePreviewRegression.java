package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonObject;
import java.nio.file.Files;
import java.nio.file.Path;

/** Standalone checks; changes are confined to a temporary test directory. */
public final class FilePreviewRegression {
    private static int checks;
    private interface Checked { void run() throws Exception; }
    static void check(boolean condition, String message) {
        checks++;
        if (!condition) throw new AssertionError(message);
    }
    private static void equal(String actual, String expected) {
        check(actual.equals(expected), "Expected " + expected + ", got " + actual);
    }
    private static void reject(Checked action) throws Exception {
        checks++;
        try { action.run(); } catch (IllegalArgumentException expected) { return; }
        throw new AssertionError("Invalid preview accepted");
    }
    static JsonObject change(String path, String kind, String diff) {
        JsonObject value = new JsonObject();
        value.addProperty("path", path);
        value.addProperty("kind", kind);
        value.addProperty("diff", diff);
        return value;
    }
    public static void main(String[] args) throws Exception {
        equal(FilePreview.apply("a\nb\n", "@@ -1,2 +1,2 @@\n a\n-b\n+c\n"), "a\nc\n");
        equal(FilePreview.apply("", "@@ -0,0 +1,1 @@\n+new\n"), "new\n");
        equal(FilePreview.apply("a\n", "@@ -1,1 +0,0 @@\n-a\n"), "");
        equal(FilePreview.apply("a\r\nb\r\n", "@@ -1,2 +1,2 @@\n a\n-b\n+c\n"), "a\r\nc\r\n");
        equal(FilePreview.apply("a", "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file"), "b");
        equal(FilePreview.apply("a\nb\nc\nd\n", "@@ -1 +1 @@\n-a\n+x\n@@ -4 +4 @@\n-d\n+y\n"), "x\nb\nc\ny\n");
        reject(() -> FilePreview.apply("wrong\n", "@@ -1 +1 @@\n-a\n+b\n"));
        reject(() -> FilePreview.apply("a\n", "@@ -1,2 +1 @@\n-a\n+b\n"));
        reject(() -> FilePreview.apply("a\n", "garbage"));
        reject(() -> FilePreview.apply("a\n", "@@ -1 +5 @@\n-a\n+b\n"));
        Path root = Files.createTempDirectory("ccgui-native-diff-");
        try {
            JsonObject add = change("new.txt", "add", "+literal\n");
            FilePreview preview = FilePreview.read(root, add);
            equal(preview.after(), "+literal\n");
            check(preview.unchanged() && !Files.exists(preview.path()), "Preview wrote file");
            Files.writeString(preview.path(), "changed\n");
            check(!preview.unchanged(), "Stale file accepted");
            reject(() -> FilePreview.read(root, add));
            JsonObject deletion = change("new.txt", "delete", "changed\n");
            equal(FilePreview.read(root, deletion).after(), "");
            deletion.addProperty("diff", "wrong\n");
            reject(() -> FilePreview.read(root, deletion));
            JsonObject update = change("new.txt", "update", "@@ -1 +1 @@\n-changed\n+next\n");
            equal(FilePreview.read(root, update).after(), "next\n");
            equal(Files.readString(preview.path()), "changed\n");
            add.addProperty("path", "../outside.txt");
            reject(() -> FilePreview.read(root, add));
            JsonObject kind = new JsonObject();
            kind.addProperty("type", "update");
            kind.add("move_path", com.google.gson.JsonNull.INSTANCE);
            update.add("kind", kind);
            equal(FilePreview.read(root, update).after(), "next\n");
            kind.addProperty("move_path", "other.txt");
            reject(() -> FilePreview.read(root, update));
        } finally {
            Files.deleteIfExists(root.resolve("new.txt"));
            Files.delete(root);
        }
        System.out.println("FilePreview regression passed: " + checks + " checks");
    }
}
