package com.github.claudecodegui.handler.file;

import com.github.claudecodegui.session.ClaudeSession.Message;
import com.github.claudecodegui.session.SessionState;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.google.gson.JsonPrimitive;
import org.junit.Assume;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

public class LocalImagePreviewTest {
    private static final String PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==";

    @Rule
    public TemporaryFolder temp = new TemporaryFolder();

    @Test
    public void readsExactProjectImageFromEncodedFileUriOrPath() throws IOException {
        Path root = temp.newFolder("项目 space").toPath();
        Path image = Files.write(root.resolve("a + %20.png"), Base64.getDecoder().decode(PNG));
        for (String path : List.of(image.toUri().toASCIIString(), image.toString(), image.getFileName().toString())) {
            assertEquals("data:image/png;base64," + PNG, LocalImagePreview.read(path, List.of(root.toFile())));
        }
        Files.delete(image);
        assertNull(LocalImagePreview.read(image.toUri().toASCIIString(), List.of(root.toFile())));
    }

    @Test
    public void externalImageRequiresExactSuccessfulViewInCurrentSession() throws IOException {
        var bases = List.of(temp.newFolder("project"));
        Path file = Files.write(temp.newFolder("screenshots").toPath().resolve("dark.png"), Base64.getDecoder().decode(PNG));
        Path other = Files.copy(file, file.resolveSibling("light.png"));
        SessionState session = new SessionState();
        for (String path : List.of(file.toString(), file.toUri().toASCIIString())) {
            JsonObject use = JsonParser.parseString("""
                {"content":[{"type":"tool_use","id":"a","name":"imageView","input":{"path":%s}}]}
                """.formatted(new JsonPrimitive(path))).getAsJsonObject();
            JsonObject receipt = JsonParser.parseString("""
                {"content":[{"type":"tool_result","tool_use_id":"a","content":"","is_error":false}]}
                """).getAsJsonObject();
            for (boolean nested : List.of(true, false)) {
                Message call = new Message(Message.Type.ASSISTANT, "", raw(use, nested));
                Message success = new Message(Message.Type.USER, "", raw(receipt, nested));
                JsonObject failed = receipt.deepCopy();
                failed.getAsJsonArray("content").get(0).getAsJsonObject().addProperty("is_error", true);
                session.replaceMessages(List.of(call));
                assertNull(LocalImagePreview.read(path, bases, session));
                session.replaceMessages(List.of(call, new Message(Message.Type.USER, "", raw(failed, nested))));
                assertNull(LocalImagePreview.read(path, bases, session));
                session.replaceMessages(List.of(call, success));
                assertEquals("data:image/png;base64," + PNG, LocalImagePreview.read(path, bases, session));
                assertNull(LocalImagePreview.read(other.toString(), bases, session));
                session.replaceMessages(List.of());
                assertNull(LocalImagePreview.read(path, bases, session));
            }
        }
    }

    private static JsonObject raw(JsonObject body, boolean nested) {
        JsonObject wrapper = new JsonObject();
        wrapper.add("message", body);
        return nested ? wrapper : body;
    }

    @Test
    public void refusesMissingInvalidAndOutOfScopeImages() throws IOException {
        Path root = temp.newFolder("workspace").toPath();
        Path outside = Files.write(root.resolveSibling("outside.png"), Base64.getDecoder().decode(PNG));
        Files.writeString(root.resolve("text.png"), "text");
        Files.write(root.resolve("mislabeled.jpg"), Base64.getDecoder().decode(PNG));
        byte[] oversized = Base64.getDecoder().decode(PNG);
        oversized[16] = 1;
        Files.write(root.resolve("oversized.png"), oversized);
        for (String path : List.of("missing.png", "text.png", "mislabeled.jpg", "oversized.png", "../outside.png",
                outside.toUri().toASCIIString(), "file://host/path.png", "https://example.com/a.png", "file:///%zz")) {
            assertNull(path, LocalImagePreview.read(path, List.of(root.toFile())));
        }
    }

    @Test
    public void refusesSymlinksLeavingTheWorkspace() throws IOException {
        Path root = temp.newFolder("workspace").toPath();
        Path outside = Files.write(root.resolveSibling("outside.png"), Base64.getDecoder().decode(PNG));
        try {
            Files.createSymbolicLink(root.resolve("link.png"), outside);
        } catch (UnsupportedOperationException | IOException e) {
            Assume.assumeNoException(e);
        }
        assertNull(LocalImagePreview.read("link.png", List.of(root.toFile())));
    }
}
