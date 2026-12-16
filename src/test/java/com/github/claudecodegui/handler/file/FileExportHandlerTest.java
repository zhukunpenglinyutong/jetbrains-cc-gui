package com.github.claudecodegui.handler.file;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.nio.file.Files;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.*;

public class FileExportHandlerTest {
    @Rule public TemporaryFolder temporary = new TemporaryFolder();

    private File selection;
    private int dialogs;
    private final CompletableFuture<Boolean> saved = new CompletableFuture<>();
    private final FileExportHandler handler = new FileExportHandler(null) {
        @Override File showSaveDialog(String title, String extension, String filename) {
            dialogs++;
            assertEquals(".json", extension);
            assertEquals("test.json", filename);
            return selection;
        }
        @Override void notifySuccess(String message) { saved.complete(true); }
        @Override void notifyError(String message) { saved.complete(false); }
    };

    @Test public void cancelDoesNotWriteOrNotify() {
        handler.chooseAndSave("test.json", "unused", ".json", "Save");
        assertEquals(1, dialogs);
        assertFalse(saved.isDone());
        assertEquals(0, temporary.getRoot().list().length);
    }

    @Test public void writesUtf8WithOneExtension() throws Exception {
        selection = new File(temporary.getRoot(), "selected");
        handler.chooseAndSave("test.json", "你好🙂", ".json", "Save");
        assertTrue(saved.get(5, TimeUnit.SECONDS));
        assertEquals(1, dialogs);
        assertEquals("你好🙂", Files.readString(temporary.getRoot().toPath().resolve("selected.json")));
    }

    @Test public void loneSurrogateIsReplacedInsteadOfFailingTheWrite() throws Exception {
        selection = new File(temporary.getRoot(), "selected.json");
        handler.chooseAndSave("test.json", "cut \ud83d", ".json", "Save");
        assertTrue(saved.get(5, TimeUnit.SECONDS));
        assertEquals("cut ?", Files.readString(selection.toPath()));
    }

    @Test public void failedWriteDoesNotReportSuccess() throws Exception {
        selection = temporary.newFolder("existing.JSON");
        handler.chooseAndSave("test.json", "content", ".json", "Save");
        assertFalse(saved.get(5, TimeUnit.SECONDS));
        assertEquals(1, dialogs);
        assertEquals(1, temporary.getRoot().list().length);
    }
}
