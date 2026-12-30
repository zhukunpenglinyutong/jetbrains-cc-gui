package com.github.claudecodegui.permission.nativeDiff;

import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.nio.charset.MalformedInputException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class FilePreviewTest {
    private Path root;

    @Before
    public void setUp() throws IOException {
        root = Files.createTempDirectory("ccgui-native-diff-test-");
    }

    @After
    public void tearDown() throws IOException {
        if (root != null && Files.exists(root)) {
            try (var stream = Files.walk(root)) {
                stream.sorted((a, b) -> b.compareTo(a)).forEach(path -> {
                    try {
                        Files.deleteIfExists(path);
                    } catch (IOException ignored) {
                        // best effort cleanup
                    }
                });
            }
        }
    }

    static JsonObject change(String path, String kind, String diff) {
        JsonObject value = new JsonObject();
        value.addProperty("path", path);
        value.addProperty("kind", kind);
        value.addProperty("diff", diff);
        return value;
    }

    @Test
    public void appliesValidUnifiedDiffs() {
        assertEquals("a\nc\n", FilePreview.apply("a\nb\n", "@@ -1,2 +1,2 @@\n a\n-b\n+c\n"));
        assertEquals("new\n", FilePreview.apply("", "@@ -0,0 +1,1 @@\n+new\n"));
        assertEquals("", FilePreview.apply("a\n", "@@ -1,1 +0,0 @@\n-a\n"));
        assertEquals("a\r\nc\r\n", FilePreview.apply("a\r\nb\r\n", "@@ -1,2 +1,2 @@\r\n a\r\n-b\r\n+c\r\n"));
        assertEquals("a\r\nc\n", FilePreview.apply("a\r\nb\r\n", "@@ -1,2 +1,2 @@\n a\n-b\n+c\n"));
        assertEquals("b", FilePreview.apply(
                "a",
                "@@ -1 +1 @@\n-a\n\\ No newline at end of file\n+b\n\\ No newline at end of file"));
        assertEquals("x\nb\nc\ny\n", FilePreview.apply(
                "a\nb\nc\nd\n",
                "@@ -1 +1 @@\n-a\n+x\n@@ -4 +4 @@\n-d\n+y\n"));
    }

    @Test
    public void preservesIndividualLineEndingsInMixedFiles() {
        assertEquals("first\nsecond\r\nafter\n", FilePreview.apply(
                "first\nsecond\r\nbefore\n",
                "@@ -1,3 +1,3 @@\n first\n second\n-before\n+after\n"));
        // Replacing a CRLF line with an LF-terminated diff line preserves the added line's LF terminator.
        assertEquals("first\nchanged\nthird\n", FilePreview.apply(
                "first\nsecond\r\nthird\n",
                "@@ -1,3 +1,3 @@\n first\n-second\n+changed\n third\n"));
        // Replacing a line with a CRLF-terminated diff line preserves the added line's CRLF terminator.
        assertEquals("first\nchanged\r\nthird\n", FilePreview.apply(
                "first\nsecond\r\nthird\n",
                "@@ -1,3 +1,3 @@\n first\n-second\r\n+changed\r\n third\n"));
    }

    @Test
    public void appliesCodexCarriageReturnHunksAndCountsEachSeparatorOnce() {
        assertEquals("a\rbbb\rsrc\rz\r", FilePreview.apply(
                "a\rb\rsrc\rz\r", "@@ -1,3 +1,3 @@\n a\r-b\r+bbb\r src\r"));
        assertEquals("a\r\nb\rc\n", FilePreview.apply(
                "a\r\nb\rold\n", "@@ -1,3 +1,3 @@\n a\r\n b\r-old\n+c\n"));
        FilePreview.validatePreviewLimits("x\r\n".repeat(FilePreview.MAX_PREVIEW_LINES), "CRLF");
        FilePreview.validatePreviewLimits("x\r".repeat(FilePreview.MAX_PREVIEW_LINES), "CR");
        assertThrowsIllegalArgument(() ->
                FilePreview.validatePreviewLimits("x\r".repeat(FilePreview.MAX_PREVIEW_LINES + 1), "CR"));
    }

    @Test
    public void preservesLiteralBackslashInRelativePathComponents() throws Exception {
        assertEquals("folder/example.txt", FilePreview.formatRelativePath(Path.of("folder", "example.txt")));

        Path folder = root.resolve("folder");
        Files.createDirectories(folder);
        Path nestedFile = folder.resolve("example.txt");
        Files.writeString(nestedFile, "nested\n");

        FilePreview nestedPreview = FilePreview.read(
                root,
                change("folder/example.txt", "update", "@@ -1 +1 @@\n-nested\n+nested2\n"),
                false,
                p -> null);
        assertEquals("folder/example.txt", nestedPreview.relativePath());

        // On POSIX filesystems (macOS/Linux), backslash is a legal character in a single filename component.
        if (!"\\".equals(root.getFileSystem().getSeparator())) {
            Path literalBackslashFile = root.resolve("folder\\example.txt");
            Files.writeString(literalBackslashFile, "literal\n");
            FilePreview literalPreview = FilePreview.read(
                    root,
                    change("folder\\example.txt", "update", "@@ -1 +1 @@\n-literal\n+literal2\n"),
                    false,
                    p -> null);
            assertEquals("folder\\example.txt", literalPreview.relativePath());
            assertNotEquals(nestedPreview.relativePath(), literalPreview.relativePath());
        }
    }

    @Test
    public void acceptsBlankContextLineWithoutLeadingSpace() {
        String before = "first\n\nold\n";
        String patch = "@@ -1,3 +1,3 @@\n first\n\n-old\n+new\n";
        assertEquals("first\n\nnew\n", FilePreview.apply(before, patch));
    }

    @Test
    public void rejectsMalformedUnifiedDiffs() {
        assertThrowsIllegalArgument(() -> FilePreview.apply("wrong\n", "@@ -1 +1 @@\n-a\n+b\n"));
        assertThrowsIllegalArgument(() -> FilePreview.apply("a\n", "@@ -1,2 +1 @@\n-a\n+b\n"));
        assertThrowsIllegalArgument(() -> FilePreview.apply("a\n", "garbage"));
        assertThrowsIllegalArgument(() -> FilePreview.apply("a\n", "@@ -1 +5 @@\n-a\n+b\n"));
    }

    @Test
    public void previewsAddUpdateDeleteWithoutTouchingDisk() throws Exception {
        JsonObject add = change("new.txt", "add", "+literal\n");
        FilePreview preview = FilePreview.read(root, add);
        assertEquals(FilePreview.Kind.ADD, preview.kind());
        assertEquals("new.txt", preview.relativePath());
        assertEquals("+literal\n", preview.after());
        assertTrue(preview.unchanged());
        assertFalse(Files.exists(preview.path()));

        Files.writeString(preview.path(), "changed\n");
        assertFalse(preview.unchanged());
        assertThrowsIllegalArgument(() -> FilePreview.read(root, add));

        JsonObject deletion = change("new.txt", "delete", "changed\n");
        FilePreview deletePreview = FilePreview.read(root, deletion);
        assertEquals(FilePreview.Kind.DELETE, deletePreview.kind());
        assertEquals("", deletePreview.after());
        deletion.addProperty("diff", "wrong\n");
        assertThrowsIllegalArgument(() -> FilePreview.read(root, deletion));

        JsonObject update = change("new.txt", "update", "@@ -1 +1 @@\n-changed\n+next\n");
        FilePreview updatePreview = FilePreview.read(root, update);
        assertEquals(FilePreview.Kind.UPDATE, updatePreview.kind());
        assertEquals("next\n", updatePreview.after());
        assertEquals("changed\n", Files.readString(preview.path()));
    }

    @Test
    public void distinguishesDeletionFromEmptyingAndSupportsEmptyFiles() throws Exception {
        Path nested = root.resolve("dir");
        Files.createDirectories(nested);
        Path target = nested.resolve("sample.txt");
        Files.writeString(target, "hello\n");

        FilePreview deletion = FilePreview.read(root, change("dir/sample.txt", "delete", "hello\n"));
        FilePreview emptied = FilePreview.read(
                root,
                change("dir/sample.txt", "update", "@@ -1,1 +0,0 @@\n-hello\n"));
        assertEquals(FilePreview.Kind.DELETE, deletion.kind());
        assertEquals(FilePreview.Kind.UPDATE, emptied.kind());
        assertEquals("dir/sample.txt", deletion.relativePath());
        assertEquals("dir/sample.txt", emptied.relativePath());
        assertEquals("", deletion.after());
        assertEquals("", emptied.after());
        assertNotEquals("Deleting a file must differ from emptying it", deletion, emptied);

        // Adding a new empty file
        FilePreview emptyAdd = FilePreview.read(root, change("dir/empty-new.txt", "add", ""));
        assertEquals(FilePreview.Kind.ADD, emptyAdd.kind());
        assertEquals("", emptyAdd.before());
        assertEquals("", emptyAdd.after());
        assertFalse(emptyAdd.existed());

        // Deleting an existing empty file and updating an existing empty file
        Path emptyExisting = nested.resolve("empty.txt");
        Files.writeString(emptyExisting, "");
        FilePreview emptyDelete = FilePreview.read(root, change("dir/empty.txt", "delete", ""));
        assertEquals(FilePreview.Kind.DELETE, emptyDelete.kind());
        assertEquals("", emptyDelete.before());
        assertEquals("", emptyDelete.after());
        assertTrue(emptyDelete.existed());

        FilePreview emptyUpdate = FilePreview.read(
                root,
                change("dir/empty.txt", "update", "@@ -0,0 +1,1 @@\n+first\n"));
        assertEquals(FilePreview.Kind.UPDATE, emptyUpdate.kind());
        assertEquals("", emptyUpdate.before());
        assertEquals("first\n", emptyUpdate.after());
    }

    @Test
    public void rejectsOutsidePathsAndRenames() throws Exception {
        Files.writeString(root.resolve("new.txt"), "changed\n");

        JsonObject outside = change("../outside.txt", "add", "body\n");
        assertThrowsIllegalArgument(() -> FilePreview.read(root, outside));

        JsonObject update = change("new.txt", "update", "@@ -1 +1 @@\n-changed\n+next\n");
        JsonObject kind = new JsonObject();
        kind.addProperty("type", "update");
        kind.add("move_path", JsonNull.INSTANCE);
        update.add("kind", kind);
        assertEquals("next\n", FilePreview.read(root, update).after());

        kind.addProperty("move_path", "other.txt");
        assertThrowsIllegalArgument(() -> FilePreview.read(root, update));
    }

    @Test(expected = MalformedInputException.class)
    public void rejectsNonUtf8FilesSoCallerCanFallback() throws Exception {
        Path gbkFile = root.resolve("gbk.txt");
        // Invalid UTF-8 byte sequence (GBK for "啊")
        Files.write(gbkFile, new byte[]{(byte) 0xB0, (byte) 0xA1, '\n'});
        JsonObject update = change("gbk.txt", "update", "@@ -1 +1 @@\n-a\n+b\n");
        FilePreview.read(root, update);
    }

    @Test
    public void translatesWslPathsOnWindows() {
        Path windowsRoot = Path.of("C:\\proj");
        assertEquals("C:\\proj\\src\\a.txt",
                FilePreview.translateWslPath(windowsRoot, "/mnt/c/proj/src/a.txt", true, p -> null));
        assertEquals("D:\\",
                FilePreview.translateWslPath(windowsRoot, "/mnt/d", true, p -> null));

        Path uncRoot = Path.of("\\\\wsl.localhost\\Ubuntu\\home\\alice\\proj");
        assertEquals("\\\\wsl.localhost\\Ubuntu\\home\\alice\\proj\\a.txt",
                FilePreview.translateWslPath(uncRoot, "/home/alice/proj/a.txt", true, p -> null));

        assertEquals("\\\\wsl.localhost\\Debian\\home\\bob\\a.txt",
                FilePreview.translateWslPath(windowsRoot, "/home/bob/a.txt", true,
                        p -> "\\\\wsl.localhost\\Debian" + p.replace('/', '\\')));

        assertEquals("/mnt/c/proj/a.txt",
                FilePreview.translateWslPath(windowsRoot, "/mnt/c/proj/a.txt", false, p -> null));
    }

    @Test
    public void readsWslMntPathAgainstWindowsDriveRoot() throws Exception {
        String rootStr = root.toAbsolutePath().normalize().toString();
        if (rootStr.length() < 3 || rootStr.charAt(1) != ':') {
            return;
        }
        Files.writeString(root.resolve("wsl.txt"), "old\n");
        char drive = Character.toLowerCase(rootStr.charAt(0));
        String wslPath = "/mnt/" + drive + rootStr.substring(2).replace('\\', '/') + "/wsl.txt";
        JsonObject update = change(wslPath, "update", "@@ -1 +1 @@\n-old\n+new\n");
        FilePreview preview = FilePreview.read(root, update, true, p -> null);
        assertEquals(root.resolve("wsl.txt").toAbsolutePath().normalize(), preview.path());
        assertEquals("wsl.txt", preview.relativePath());
        assertEquals("new\n", preview.after());

        String outsideWslPath = "/mnt/" + (drive == 'z' ? 'y' : 'z') + "/other/wsl.txt";
        JsonObject outside = change(outsideWslPath.toLowerCase(Locale.ROOT), "add", "x\n");
        assertThrowsIllegalArgument(() -> FilePreview.read(root, outside, true, p -> null));
    }

    @Test
    public void normalizesWslWorkingDirectoryConsistentlyForDriveMountsAndDistroRoots() throws Exception {
        // Drive mount after thread/settings/updated sets session cwd to /mnt/c/proj.
        Path driveRoot = FilePreview.normalizeRootPath("/mnt/c/proj", "C:\\proj", true, p -> null);
        assertEquals(Path.of("C:\\proj"), driveRoot);

        // Distro-local root preserves the open project's WSL distro UNC prefix.
        Path distroRoot = FilePreview.normalizeRootPath(
                "/home/alice/proj",
                "//wsl.localhost/Ubuntu-22.04/home/alice/proj",
                true,
                p -> null);
        assertEquals(Path.of("\\\\wsl.localhost\\Ubuntu-22.04\\home\\alice\\proj"), distroRoot);

        // Distro-local root falls back to wslToUnc when projectBasePath is not a WSL UNC path.
        Path fallbackDistroRoot = FilePreview.normalizeRootPath(
                "/home/bob/proj",
                null,
                true,
                p -> "\\\\wsl.localhost\\Debian" + p.replace('/', '\\'));
        assertEquals(Path.of("\\\\wsl.localhost\\Debian\\home\\bob\\proj"), fallbackDistroRoot);

        // End-to-end on Windows drive root: normalized /mnt/<drive> root matches /mnt/<drive> proposed file.
        String rootStr = root.toAbsolutePath().normalize().toString();
        if (rootStr.length() >= 3 && rootStr.charAt(1) == ':') {
            Files.writeString(root.resolve("synced.txt"), "before\n");
            char drive = Character.toLowerCase(rootStr.charAt(0));
            String wslRootStr = "/mnt/" + drive + rootStr.substring(2).replace('\\', '/');
            Path normalizedWslRoot = FilePreview.normalizeRootPath(wslRootStr, null, true, p -> null);
            FilePreview preview = FilePreview.read(
                    normalizedWslRoot,
                    change(wslRootStr + "/synced.txt", "update", "@@ -1 +1 @@\n-before\n+after\n"),
                    true,
                    p -> null);
            assertEquals("synced.txt", preview.relativePath());
            assertEquals("after\n", preview.after());
        }
    }

    @Test
    public void detectsPhysicalTargetAliasesAcrossSymlinksAndCaseRules() throws Exception {
        Path original = root.resolve("a.txt");
        Files.writeString(original, "old\n");
        FilePreview originalPreview = FilePreview.read(
                root, change("a.txt", "update", "@@ -1 +1 @@\n-old\n+new\n"));

        // Additions differing only in case conflict on case-insensitive volumes, but stay distinct on case-sensitive ones.
        FilePreview addLower = FilePreview.read(root, change("fresh.txt", "add", "one\n"));
        FilePreview addUpper = FilePreview.read(root, change("FRESH.TXT", "add", "two\n"));
        assertTrue(FilePreview.samePhysicalTarget(addLower, addUpper, () -> true));
        assertFalse(FilePreview.samePhysicalTarget(addLower, addUpper, () -> false));

        // Same-identity check for unsaved documents works on symlink aliases when supported by the OS.
        Path symlink = root.resolve("link.txt");
        boolean symlinkCreated = false;
        try {
            Files.createSymbolicLink(symlink, original);
            symlinkCreated = true;
        } catch (UnsupportedOperationException | IOException | SecurityException ignored) {
            // Symlink creation may require elevated privileges on Windows.
        }
        if (symlinkCreated) {
            FilePreview symlinkPreview = FilePreview.read(
                    root, change("link.txt", "update", "@@ -1 +1 @@\n-old\n+other\n"));
            assertTrue(FilePreview.samePhysicalTarget(originalPreview, symlinkPreview));
            assertTrue(NativeFileReview.sameLocalFile(original.toString(), symlinkPreview, null));
            assertTrue(NativeFileReview.sameLocalFile(symlink.toString(), originalPreview, null));
        }

        // Case-only alias matches on case-insensitive filesystems (Windows/macOS default).
        Path upperAlias = root.resolve("A.TXT");
        if (Files.exists(upperAlias) && Files.isSameFile(original, upperAlias)) {
            assertTrue(NativeFileReview.sameLocalFile(upperAlias.toString(), originalPreview, null));
        }
    }

    @Test
    public void rejectsExcessiveLineCountAndOversizedPreviews() throws Exception {
        StringBuilder manyLines = new StringBuilder();
        for (int i = 0; i < FilePreview.MAX_PREVIEW_LINES + 5; i++) {
            manyLines.append("x\n");
        }
        Path tallFile = root.resolve("tall.txt");
        Files.writeString(tallFile, manyLines.toString());
        JsonObject tallUpdate = change("tall.txt", "update", "@@ -1 +1 @@\n-x\n+y\n");
        assertThrowsIllegalArgument(() -> FilePreview.read(root, tallUpdate));

        Path hugeFile = root.resolve("huge.txt");
        Files.write(hugeFile, new byte[(int) FilePreview.MAX_PREVIEW_BYTES + 16]);
        JsonObject hugeUpdate = change("huge.txt", "update", "@@ -1 +1 @@\n-a\n+b\n");
        assertThrowsIllegalArgument(() -> FilePreview.read(root, hugeUpdate));

        // Literal ADD must also enforce consistent line-count and UTF-8 byte-size limits.
        JsonObject tallAdd = change("tall-add.txt", "add", manyLines.toString());
        assertThrowsIllegalArgument(() -> FilePreview.read(root, tallAdd));

        // 400,000 Chinese chars = 400,000 chars (< 1M chars) but 1,200,000 UTF-8 bytes (> 1 MiB).
        String multibyteOver1MiB = "中".repeat(400_000);
        JsonObject multibyteAdd = change("chinese-add.txt", "add", multibyteOver1MiB);
        assertThrowsIllegalArgument(() -> FilePreview.read(root, multibyteAdd));
    }

    @Test
    public void preservesCompleteWslUncRootsForExplicitCwdAndProjectBaseFallback() {
        // Explicit forward-slash WSL UNC cwd must not be double-prefixed by wslToUnc.
        Path explicitLocalhost = FilePreview.normalizeRootPath(
                "//wsl.localhost/Ubuntu/home/me/repo",
                null,
                true,
                p -> "\\\\wsl.localhost\\Ubuntu" + p.replace('/', '\\'));
        assertEquals(Path.of("\\\\wsl.localhost\\Ubuntu\\home\\me\\repo"), explicitLocalhost);

        Path explicitWslDollar = FilePreview.normalizeRootPath(
                "//wsl$/Ubuntu-22.04/home/me/repo",
                null,
                true,
                p -> "\\\\wsl$\\Ubuntu-22.04" + p.replace('/', '\\'));
        assertEquals(Path.of("\\\\wsl$\\Ubuntu-22.04\\home\\me\\repo"), explicitWslDollar);

        // projectBasePath fallback when sessionCwd is null/blank preserves complete UNC root.
        Path fallbackLocalhost = FilePreview.normalizeRootPath(
                null,
                "//wsl.localhost/Ubuntu/home/me/repo",
                true,
                p -> "\\\\wsl.localhost\\Ubuntu" + p.replace('/', '\\'));
        assertEquals(Path.of("\\\\wsl.localhost\\Ubuntu\\home\\me\\repo"), fallbackLocalhost);

        Path fallbackWslDollar = FilePreview.normalizeRootPath(
                "   ",
                "//wsl$/Debian/home/me/repo",
                true,
                p -> "\\\\wsl$\\Debian" + p.replace('/', '\\'));
        assertEquals(Path.of("\\\\wsl$\\Debian\\home\\me\\repo"), fallbackWslDollar);
    }

    @Test
    public void rejectsSavesOutsideHunksBeforeFirstReadIncludingAppends() throws Exception {
        Path target = root.resolve("sample.txt");
        long startedAt = 1_750_000_000_000L;
        JsonArray replace = new JsonArray();
        replace.add(change("sample.txt", "update", "@@ -3,3 +3,3 @@\n two\n-src\n+new\n three\n"));
        // The original first line was "intro". Coordinates still match after a save,
        // but replaying the original patch now finds "src" on line one.
        Files.writeString(target, "src\none\ntwo\nsrc\nthree\nfour\n");
        Files.setLastModifiedTime(target, FileTime.fromMillis(startedAt + 2_000L));
        assertTrue(FilePreview.preflightBatch(root, replace, null, null, startedAt).isStale());

        JsonArray append = new JsonArray();
        append.add(change("sample.txt", "update", "@@ -1 +1,2 @@\n old\n+agent\n"));
        Files.writeString(target, "old\nuser\n");
        Files.setLastModifiedTime(target, FileTime.fromMillis(startedAt));
        assertTrue(FilePreview.preflightBatch(root, append, null, null, startedAt).isStale());

        Files.writeString(target, "old\n");
        Files.setLastModifiedTime(target, FileTime.fromMillis(startedAt - 2_000L));
        FilePreview.BatchPreflight valid = FilePreview.preflightBatch(root, append, null, FilePreview::unchanged, startedAt);
        assertTrue(valid.canShowNative());
        assertEquals("old\nagent\n", valid.previews().get(0).after());
    }

    @Test
    public void rechecksMissingTargetParentsAndCanonicalDestination() throws Exception {
        FilePreview add = FilePreview.read(root, change("container/nested/new.txt", "add", "body\n"));
        Path parent = root.resolve("container");
        Files.writeString(parent, "occupied\n");
        assertFalse(add.unchanged());
        Files.delete(parent);
        Files.createDirectory(parent);
        assertTrue("Creating the intended directory is fine", add.unchanged());
        Files.delete(parent);
        Path redirected = Files.createDirectory(root.resolve("redirected"));
        try {
            Files.createSymbolicLink(parent, redirected);
        } catch (UnsupportedOperationException | IOException | SecurityException ignored) {
            return;
        }
        assertFalse("An in-root redirect still changes the reviewed destination", add.unchanged());
        Files.delete(parent);
        Files.createDirectories(parent.resolve("nested"));
        Files.createSymbolicLink(add.path(), root.resolve("missing"));
        assertFalse("A dangling symlink occupies the leaf", add.unchanged());
    }

    private static JsonObject move(String from, String to) {
        JsonObject value = change(from, "update", "@@ -1 +1 @@\n-src\n+new\n\n\nMoved to: " + to);
        JsonObject kind = new JsonObject();
        kind.addProperty("type", "update");
        kind.addProperty("move_path", to);
        value.add("kind", kind);
        return value;
    }

    @Test
    public void checksBothEndsOfTheSameMoveAndRejectsUnseenOverwrites() throws Exception {
        Files.writeString(root.resolve("a.txt"), "src\n");
        Files.writeString(root.resolve("b.txt"), "user work\n");
        for (String alias : new String[]{"a.txt", "A.txt", "a.txt/sub.txt"}) {
            JsonArray sameEntry = new JsonArray();
            sameEntry.add(move("a.txt", alias));
            assertTrue(FilePreview.preflightBatch(root, sameEntry, () -> true, null).hasConflict());
        }
        JsonArray overwrite = new JsonArray();
        overwrite.add(move("a.txt", "b.txt"));
        FilePreview.BatchPreflight result = FilePreview.preflightBatch(root, overwrite, null, null);
        assertTrue(result.isStale());
        assertEquals("b.txt", result.staleDetail());
        assertEquals("user work\n", Files.readString(root.resolve("b.txt")));

        JsonArray stale = new JsonArray();
        stale.add(move("b.txt", "unused.txt"));
        assertTrue("A move must also match the source hunk", FilePreview.preflightBatch(root, stale, null, null).isStale());
    }

    @Test
    public void keepsBothMoveSnapshotsAndOtherVerifiableTargetsOnWebFallback() throws Exception {
        Path source = Files.writeString(root.resolve("a.txt"), "src\n");
        Path notes = Files.writeString(root.resolve("notes.txt"), "old note\n");
        JsonArray changes = new JsonArray();
        changes.add(move("a.txt", "b.txt"));
        changes.add(change("notes.txt", "delete", "old note\n"));
        changes.add(change("unrenderable.txt", "update", "unknown format"));
        Files.writeString(root.resolve("unrenderable.txt"), "before\n");

        FilePreview.BatchPreflight batch = FilePreview.preflightBatch(root, changes, null, FilePreview::unchanged);
        assertFalse(batch.canShowNative());
        assertFalse(batch.hasConflict());
        assertFalse(batch.isStale());
        assertEquals(4, batch.previews().size());
        assertTrue(FilePreview.preflightBatch(root, changes, null, file -> !file.relativePath().equals("b.txt")).isStale());
        Files.writeString(source, "edited source\n");
        Files.writeString(root.resolve("b.txt"), "unseen\n");
        Files.writeString(notes, "new note\n");
        Files.writeString(root.resolve("unrenderable.txt"), "edited\n");
        for (FilePreview snapshot : batch.previews()) {
            assertFalse(snapshot.relativePath(), snapshot.unchanged());
        }
    }

    @Test
    public void checksVolumeCaseRulesOncePerDirectoryOnEachPass() {
        JsonArray changes = new JsonArray();
        for (int i = 0; i < 100; i++) {
            String folder = i % 2 == 0 ? "Container" : "CONTAINER";
            changes.add(change(folder + "/child/" + i + ".txt", "add", "new\n"));
        }
        AtomicInteger probes = new AtomicInteger();
        FilePreview.BatchPreflight batch = FilePreview.preflightBatch(root, changes, () -> probes.incrementAndGet() > 0, null);
        assertTrue(batch.canShowNative());
        assertEquals(3, probes.get());
        assertNull(FilePreview.findLiveBatchConflict(batch.previews(), () -> probes.incrementAndGet() > 0));
        assertEquals(6, probes.get());
    }

    @Test
    public void distinguishesStaleMismatchFromUnsupportedFormatInPreflight() throws Exception {
        Path existing = root.resolve("keep.txt");
        Files.writeString(existing, "newer user text\n");

        // Deleting a file whose disk contents changed -> stale mismatch (not unsupported format).
        JsonArray staleDelete = new JsonArray();
        staleDelete.add(change("keep.txt", "delete", "older text\n"));
        FilePreview.BatchPreflight deleteResult = FilePreview.preflightBatch(root, staleDelete, null, null);
        assertTrue(deleteResult.isStale());
        assertFalse(deleteResult.hasConflict());
        assertEquals("keep.txt", deleteResult.staleDetail());

        // Empty ADD over an existing file -> stale mismatch (must never truncate existing file).
        JsonArray emptyAddOverExisting = new JsonArray();
        emptyAddOverExisting.add(change("keep.txt", "add", ""));
        FilePreview.BatchPreflight addResult = FilePreview.preflightBatch(root, emptyAddOverExisting, null, null);
        assertTrue(addResult.isStale());
        assertFalse(addResult.hasConflict());
        assertEquals("keep.txt", addResult.staleDetail());

        // Clean rename -> unsupported display format (neither conflict nor stale).
        JsonObject rename = change("keep.txt", "update", "@@ -1 +1 @@\n-newer user text\n+updated\n");
        JsonObject renameKind = new JsonObject();
        renameKind.addProperty("type", "update");
        renameKind.addProperty("move_path", "renamed.txt");
        rename.add("kind", renameKind);
        JsonArray cleanRename = new JsonArray();
        cleanRename.add(rename);
        FilePreview.BatchPreflight renameResult = FilePreview.preflightBatch(root, cleanRename, null, null);
        assertFalse(renameResult.hasConflict());
        assertFalse(renameResult.isStale());
        assertFalse(renameResult.canShowNative());
        assertNotNull(renameResult.firstError());
    }

    @Test
    public void preflightsEntireBatchIncludingRenameDestinationsAndFileDirCollisions() throws Exception {
        Files.writeString(root.resolve("src.txt"), "src\n");
        Files.writeString(root.resolve("a.txt"), "old\n");

        JsonObject renameFirst = change("src.txt", "update", "@@ -1 +1 @@\n-src\n+src2\n");
        JsonObject renameKind = new JsonObject();
        renameKind.addProperty("type", "update");
        renameKind.addProperty("move_path", "moved.txt");
        renameFirst.add("kind", renameKind);

        JsonObject addLower = change("dup.txt", "add", "one\n");
        JsonObject addUpper = change("DUP.TXT", "add", "two\n");

        // Rename first must NOT short-circuit conflict detection on later entries.
        JsonArray renameBeforeConflict = new JsonArray();
        renameBeforeConflict.add(renameFirst);
        renameBeforeConflict.add(addLower);
        renameBeforeConflict.add(addUpper);
        FilePreview.BatchPreflight beforeResult =
                FilePreview.preflightBatch(root, renameBeforeConflict, () -> true, null);
        assertTrue("Conflict after rename must still be detected", beforeResult.hasConflict());

        // Rename last detects the same conflict.
        JsonArray renameAfterConflict = new JsonArray();
        renameAfterConflict.add(addLower);
        renameAfterConflict.add(addUpper);
        renameAfterConflict.add(renameFirst);
        FilePreview.BatchPreflight afterResult =
                FilePreview.preflightBatch(root, renameAfterConflict, () -> true, null);
        assertTrue(afterResult.hasConflict());

        // Rename destination conflicting with another entry on a case-insensitive volume.
        JsonObject renameToDest = change("src.txt", "update", "@@ -1 +1 @@\n-src\n+src2\n");
        JsonObject renameToDestKind = new JsonObject();
        renameToDestKind.addProperty("type", "update");
        renameToDestKind.addProperty("move_path", "target.txt");
        renameToDest.add("kind", renameToDestKind);
        JsonArray renameDestConflict = new JsonArray();
        renameDestConflict.add(renameToDest);
        renameDestConflict.add(change("TARGET.TXT", "add", "other\n"));
        assertTrue(FilePreview.preflightBatch(root, renameDestConflict, () -> true, null).hasConflict());

        // File-vs-directory ancestor/descendant collision: adding both foo.txt and foo.txt/child.txt.
        JsonArray fileDirCollision = new JsonArray();
        fileDirCollision.add(change("foo.txt", "add", "file\n"));
        fileDirCollision.add(change("foo.txt/child.txt", "add", "nested\n"));
        assertTrue(FilePreview.preflightBatch(root, fileDirCollision, () -> false, null).hasConflict());

        // Case-insensitive file-vs-directory collision: foo.txt and FOO.TXT/child.txt.
        JsonArray ciFileDirCollision = new JsonArray();
        ciFileDirCollision.add(change("foo.txt", "add", "file\n"));
        ciFileDirCollision.add(change("FOO.TXT/child.txt", "add", "nested\n"));
        assertTrue(FilePreview.preflightBatch(root, ciFileDirCollision, () -> true, null).hasConflict());
    }

    @Test
    public void distinguishesHardLinkRemovalsFromSharedContentWrites() throws Exception {
        Path link1 = root.resolve("link1.txt");
        Path link2 = root.resolve("link2.txt");
        Files.writeString(link1, "shared\n");
        boolean hardLinkCreated = false;
        try {
            Files.createLink(link2, link1);
            hardLinkCreated = Files.isSameFile(link1, link2);
        } catch (UnsupportedOperationException | IOException | SecurityException ignored) {
            // Hard links may not be supported on some filesystems.
        }
        if (!hardLinkCreated) {
            return;
        }

        // Deleting two distinct hard links is valid (unlinks two directory entries).
        JsonArray deleteBoth = new JsonArray();
        deleteBoth.add(change("link1.txt", "delete", "shared\n"));
        deleteBoth.add(change("link2.txt", "delete", "shared\n"));
        FilePreview.BatchPreflight deleteBothResult = FilePreview.preflightBatch(root, deleteBoth, null, null);
        assertFalse("Deleting two distinct hard links must not conflict", deleteBothResult.hasConflict());
        assertTrue(deleteBothResult.canShowNative());

        // Deleting one hard link while updating the other is valid.
        JsonArray deleteAndUpdate = new JsonArray();
        deleteAndUpdate.add(change("link1.txt", "delete", "shared\n"));
        deleteAndUpdate.add(change("link2.txt", "update", "@@ -1 +1 @@\n-shared\n+updated\n"));
        FilePreview.BatchPreflight deleteUpdateResult = FilePreview.preflightBatch(root, deleteAndUpdate, null, null);
        assertFalse("Deleting one hard link while updating another must not conflict",
                deleteUpdateResult.hasConflict());
        assertTrue(deleteUpdateResult.canShowNative());

        // Updating both hard links writes shared contents -> conflict!
        JsonArray updateBoth = new JsonArray();
        updateBoth.add(change("link1.txt", "update", "@@ -1 +1 @@\n-shared\n+one\n"));
        updateBoth.add(change("link2.txt", "update", "@@ -1 +1 @@\n-shared\n+two\n"));
        FilePreview.BatchPreflight updateBothResult = FilePreview.preflightBatch(root, updateBoth, null, null);
        assertTrue("Updating two hard links to the same file must conflict", updateBothResult.hasConflict());

        // Live batch revalidation detects hard-link substitution after initial preview creation.
        Path separateA = root.resolve("sep-a.txt");
        Path separateB = root.resolve("sep-b.txt");
        Files.writeString(separateA, "same\n");
        Files.writeString(separateB, "same\n");
        FilePreview prevA = FilePreview.read(root, change("sep-a.txt", "update", "@@ -1 +1 @@\n-same\n+a\n"));
        FilePreview prevB = FilePreview.read(root, change("sep-b.txt", "update", "@@ -1 +1 @@\n-same\n+b\n"));
        assertNull(FilePreview.findLiveBatchConflict(java.util.List.of(prevA, prevB), null));

        // Replace separateB with a hard link to separateA (same content -> per-file unchanged() stays true!).
        Files.delete(separateB);
        Files.createLink(separateB, separateA);
        assertTrue(prevA.unchanged());
        assertTrue(prevB.unchanged());
        assertNotNull("Dispatch-time batch revalidation must catch hard-link substitution",
                FilePreview.findLiveBatchConflict(java.util.List.of(prevA, prevB), null));
    }

    @FunctionalInterface
    private interface ThrowingRunnable {
        void run() throws Exception;
    }

    private static void assertThrowsIllegalArgument(ThrowingRunnable action) {
        try {
            action.run();
        } catch (IllegalArgumentException expected) {
            return;
        } catch (Exception other) {
            fail("Expected IllegalArgumentException, got " + other);
        }
        fail("Expected IllegalArgumentException to be thrown");
    }
}
