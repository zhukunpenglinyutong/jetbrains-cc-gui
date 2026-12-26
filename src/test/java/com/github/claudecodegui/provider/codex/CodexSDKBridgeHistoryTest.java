package com.github.claudecodegui.provider.codex;

import com.github.claudecodegui.provider.common.SessionHistoryNotFoundException;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.MessageParser;
import com.github.claudecodegui.util.MessageJsonConverter;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import org.junit.Test;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Base64;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class CodexSDKBridgeHistoryTest {

    @Test
    public void identifiesReservedProvidersFromSavedSessionMetadata() throws IOException {
        Path sessions = Files.createTempDirectory("codex-provider-metadata");
        try {
            writeSessionFile(sessions, "11111111-1111-4111-8111-111111111111", line(
                    "2026-09-08T13:52:00Z", "session_meta",
                    "{\"id\":\"11111111-1111-4111-8111-111111111111\",\"model_provider\":\"openai\"}"));
            writeSessionFile(sessions, "22222222-2222-4222-8222-222222222222", line(
                    "2026-09-08T13:52:00Z", "session_meta",
                    "{\"id\":\"22222222-2222-4222-8222-222222222222\",\"model_provider\":\"ccgui_session\"}"));
            CodexSDKBridge bridge = new CodexSDKBridge(sessions);
            assertTrue(bridge.hasReservedRecordedProvider("11111111-1111-4111-8111-111111111111"));
            assertFalse(bridge.hasReservedRecordedProvider("22222222-2222-4222-8222-222222222222"));
            assertFalse(bridge.hasReservedRecordedProvider("missing"));
        } finally {
            deleteDirectory(sessions);
        }
    }

    @Test
    public void persistedAttachmentSurvivesBridgeRestartAndReplaysFromHistory() throws IOException {
        Path rootDir = Files.createTempDirectory("codex-sdk-bridge-persisted-image");
        Path sessionsDir = rootDir.resolve("sessions");
        Path imageStorageDir = rootDir.resolve("images");
        try {
            byte[] imageBytes = "persistent-png-bytes".getBytes(StandardCharsets.UTF_8);
            ClaudeSession.Attachment attachment = new ClaudeSession.Attachment(
                    "screenshot.png",
                    "image/png",
                    Base64.getEncoder().encodeToString(imageBytes)
            );
            CodexSDKBridge sendingBridge = new CodexSDKBridge(sessionsDir, imageStorageDir);

            JsonArray codexAttachments = sendingBridge.buildCodexAttachments(List.of(attachment));

            assertEquals(1, codexAttachments.size());
            Path persistedImage = Path.of(codexAttachments.get(0).getAsJsonObject().get("path").getAsString());
            assertTrue(persistedImage.startsWith(imageStorageDir));
            assertTrue(Files.isRegularFile(persistedImage));
            writeSessionFile(
                    sessionsDir,
                    "session-persisted-image",
                    line("2026-09-08T13:52:00Z", "event_msg",
                            "{\"type\":\"user_message\",\"message\":\"\",\"local_images\":[\""
                                    + escapeJson(persistedImage.toString()) + "\"]}")
            );

            CodexSDKBridge restartedBridge = new CodexSDKBridge(sessionsDir, imageStorageDir);
            List<JsonObject> messages = restartedBridge.getSessionMessages(
                    "session-persisted-image",
                    sessionsDir.toString()
            );

            assertEquals(1, messages.size());
            JsonArray contentBlocks = messages.get(0).getAsJsonObject("raw").getAsJsonArray("content");
            assertEquals(1, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString()
                    .startsWith("data:image/png;base64,"));
        } finally {
            deleteDirectory(rootDir);
        }
    }

    @Test
    public void getSessionMessagesReadsPersistedCodexHistory() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history");
        try {
            writeSessionFile(
                    sessionsDir,
                    "session-restore",
                    line("2026-03-10T10:00:00Z", "event_msg",
                            "{\"type\":\"user_message\",\"message\":\"Restore Codex tab\"}"),
                    line("2026-03-10T10:01:00Z", "response_item",
                            "{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"Restored from Codex history\"}]}" )
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);

            List<JsonObject> messages = bridge.getSessionMessages("session-restore", sessionsDir.toString());

            assertEquals(2, messages.size());
            assertEquals("user", messages.get(0).get("type").getAsString());
            assertEquals("Restore Codex tab", messages.get(0).get("content").getAsString());
            assertEquals("assistant", messages.get(1).get("type").getAsString());
            assertEquals("Restored from Codex history", messages.get(1).get("content").getAsString());
        } finally {
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void getSessionMessagesReportsMissingRolloutInsteadOfEmptyTranscript() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history-pruned");
        try {
            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);

            SessionHistoryNotFoundException exception = assertThrows(SessionHistoryNotFoundException.class,
                    () -> bridge.getSessionMessages("session-pruned-by-cli", sessionsDir.toString()));

            assertTrue(exception.getMessage().contains("session-pruned-by-cli"));
        } finally {
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void getSessionMessagesPreservesToolResultForAutoRestore() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history-tool-result");
        try {
            writeSessionFile(
                    sessionsDir,
                    "session-tool-result",
                    line("2026-03-10T10:00:00Z", "response_item",
                            "{\"type\":\"function_call_output\",\"call_id\":\"call-1\",\"output\":\"command output\"}")
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);
            List<JsonObject> messages = bridge.getSessionMessages("session-tool-result", sessionsDir.toString());

            assertEquals(1, messages.size());
            assertEquals("user", messages.get(0).get("type").getAsString());
            assertEquals("[tool_result]", messages.get(0).get("content").getAsString());
            assertEquals("tool_result", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().get("type").getAsString());
            assertEquals("call-1", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().get("tool_use_id").getAsString());
            assertEquals("command output", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().get("content").getAsString());

            ClaudeSession.Message restored = new MessageParser().parseServerMessage(messages.get(0));
            assertNotNull(restored);
            assertEquals(ClaudeSession.Message.Type.USER, restored.type);
            assertEquals("[tool_result]", restored.content);
            assertEquals("tool_result", restored.raw.getAsJsonArray("content").get(0).getAsJsonObject().get("type").getAsString());
        } finally {
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void autoRestoreTransportPreservesToolUseAndResultBlocks() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-auto-restore-transport");
        try {
            writeSessionFile(
                    sessionsDir,
                    "session-auto-restore-transport",
                    line("2026-03-10T10:00:00Z", "response_item",
                            "{\"type\":\"function_call\",\"call_id\":\"call-search-1\",\"name\":\"shell_command\",\"arguments\":\"{\\\"command\\\":\\\"rg TODO src\\\"}\"}"),
                    line("2026-03-10T10:00:01Z", "response_item",
                            "{\"type\":\"function_call_output\",\"call_id\":\"call-search-1\",\"output\":\"src/Main.java:10: TODO\"}")
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);
            List<JsonObject> historyMessages =
                    bridge.getSessionMessages("session-auto-restore-transport", sessionsDir.toString());
            MessageParser parser = new MessageParser();
            List<ClaudeSession.Message> restoredMessages = historyMessages.stream()
                    .map(parser::parseServerMessage)
                    .toList();

            JsonArray transported = JsonParser.parseString(
                    MessageJsonConverter.convertMessagesToJson(restoredMessages)
            ).getAsJsonArray();

            JsonObject transportedToolUse = transported.get(0)
                    .getAsJsonObject()
                    .getAsJsonObject("raw")
                    .getAsJsonArray("content")
                    .get(0)
                    .getAsJsonObject();
            assertEquals("tool_use", transportedToolUse.get("type").getAsString());
            assertEquals("glob", transportedToolUse.get("name").getAsString());
            assertEquals("rg TODO src", transportedToolUse.getAsJsonObject("input").get("command").getAsString());

            JsonObject transportedToolResult = transported.get(1)
                    .getAsJsonObject()
                    .getAsJsonObject("raw")
                    .getAsJsonArray("content")
                    .get(0)
                    .getAsJsonObject();
            assertEquals("tool_result", transportedToolResult.get("type").getAsString());
            assertEquals("call-search-1", transportedToolResult.get("tool_use_id").getAsString());
            assertEquals("src/Main.java:10: TODO", transportedToolResult.get("content").getAsString());
        } finally {
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void getSessionMessagesMatchesHistoryPanelForCustomToolCalls() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history-custom-tool");
        try {
            writeSessionFile(
                    sessionsDir,
                    "session-custom-tool",
                    line("2026-03-10T10:00:00Z", "response_item",
                            "{\"type\":\"custom_tool_call\",\"call_id\":\"custom-1\",\"name\":\"apply_patch\",\"input\":\"*** Update File: src/Main.java\\n-old\\n+new\"}")
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);
            List<JsonObject> messages = bridge.getSessionMessages("session-custom-tool", sessionsDir.toString());

            assertEquals(1, messages.size());
            assertEquals("assistant", messages.get(0).get("type").getAsString());
            assertEquals("tool_use", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().get("type").getAsString());
            assertEquals("apply_patch", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().get("name").getAsString());
            assertEquals("src/Main.java", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().getAsJsonObject("input").get("file_path").getAsString());
        } finally {
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void getSessionMessagesNormalizesToolNamesLikeHistoryPanelPath() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history-tool-name");
        try {
            writeSessionFile(
                    sessionsDir,
                    "session-tool-name",
                    line("2026-03-10T10:00:00Z", "response_item",
                            "{\"type\":\"function_call\",\"call_id\":\"call-2\",\"name\":\"shell_command\",\"arguments\":\"{\\\"command\\\":\\\"cat README.md\\\"}\"}")
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);
            List<JsonObject> messages = bridge.getSessionMessages("session-tool-name", sessionsDir.toString());

            assertEquals(1, messages.size());
            assertEquals("assistant", messages.get(0).get("type").getAsString());
            assertEquals("read", messages.get(0).getAsJsonObject("raw").getAsJsonArray("content").get(0).getAsJsonObject().get("name").getAsString());
            assertEquals("Tool: read", messages.get(0).get("content").getAsString());
        } finally {
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void getSessionMessagesRestoresLocalImagesForHistoryReplay() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history-local-image");
        Path imagePath = Files.createTempFile("codex-sdk-bridge-image", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));
            writeSessionFile(
                    sessionsDir,
                    "session-local-image",
                    line("2026-05-11T09:02:20Z", "event_msg",
                            "{\"type\":\"user_message\",\"message\":\"Restore image\",\"local_images\":[\"" + escapeJson(imagePath.toString()) + "\"]}")
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);
            List<JsonObject> messages = bridge.getSessionMessages("session-local-image", sessionsDir.toString());

            assertEquals(1, messages.size());
            assertEquals("user", messages.get(0).get("type").getAsString());
            assertEquals("Restore image", messages.get(0).get("content").getAsString());
            JsonArray contentBlocks = messages.get(0).getAsJsonObject("raw").getAsJsonArray("content");
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
        } finally {
            Files.deleteIfExists(imagePath);
            deleteDirectory(sessionsDir);
        }
    }

    @Test
    public void getSessionMessagesKeepsImageOnlyHistoryReplay() throws IOException {
        Path sessionsDir = Files.createTempDirectory("codex-sdk-bridge-history-image-only");
        Path imagePath = Files.createTempFile("codex-sdk-bridge-image-only", ".png");
        try {
            Files.write(imagePath, "png-bytes".getBytes(StandardCharsets.UTF_8));
            writeSessionFile(
                    sessionsDir,
                    "session-image-only",
                    line("2026-05-11T09:03:20Z", "event_msg",
                            "{\"type\":\"user_message\",\"message\":\"\",\"local_images\":[\"" + escapeJson(imagePath.toString()) + "\"]}")
            );

            CodexSDKBridge bridge = new CodexSDKBridge(sessionsDir);
            List<JsonObject> messages = bridge.getSessionMessages("session-image-only", sessionsDir.toString());

            assertEquals(1, messages.size());
            assertEquals("user", messages.get(0).get("type").getAsString());
            assertEquals("", messages.get(0).get("content").getAsString());
            JsonArray contentBlocks = messages.get(0).getAsJsonObject("raw").getAsJsonArray("content");
            assertEquals(1, contentBlocks.size());
            assertEquals("image", contentBlocks.get(0).getAsJsonObject().get("type").getAsString());
            assertTrue(contentBlocks.get(0).getAsJsonObject().get("src").getAsString().startsWith("data:image/png;base64,"));
        } finally {
            Files.deleteIfExists(imagePath);
            deleteDirectory(sessionsDir);
        }
    }

    private static Path writeSessionFile(Path dir, String sessionId, String... lines) throws IOException {
        Files.createDirectories(dir);
        Path file = dir.resolve(sessionId + ".jsonl");
        Files.write(file, String.join("\n", lines).concat("\n").getBytes(java.nio.charset.StandardCharsets.UTF_8));
        return file;
    }

    private static String line(String timestamp, String type, String payloadJson) {
        return "{\"timestamp\":\"" + timestamp + "\",\"type\":\"" + type + "\",\"payload\":" + payloadJson + "}";
    }

    private static String escapeJson(String value) {
        return value.replace("\\", "\\\\").replace("\"", "\\\"");
    }

    private static void deleteDirectory(Path path) throws IOException {
        if (!Files.exists(path)) {
            return;
        }
        try (java.util.stream.Stream<Path> paths = Files.walk(path)) {
            paths.sorted(java.util.Comparator.reverseOrder()).forEach(p -> {
                try {
                    Files.deleteIfExists(p);
                } catch (IOException ignored) {
                }
            });
        }
    }
}
