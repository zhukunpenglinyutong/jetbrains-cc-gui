package com.github.claudecodegui.provider.devin;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import org.junit.Test;

import java.io.File;
import java.util.function.BooleanSupplier;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class DevinHistoryReaderTest {

    @Test
    public void wslTranslatesProjectPathsWithoutChangingFollowUpIdentity() {
        for (String cwd : new String[]{"D:\\project", "\\\\wsl.localhost\\Ubuntu\\mnt\\d\\project"}) {
            JsonObject input = new JsonObject();
            input.addProperty("cwd", cwd);
            input.addProperty("permissionMode", "plan");
            input.addProperty("sessionId", "existing");
            DevinCliBridge.prepareStdin(input, false);
            assertEquals(cwd, input.get("cwd").getAsString());
            DevinCliBridge.prepareStdin(input, true);
            assertEquals("/mnt/d/project", input.get("cwd").getAsString());
            assertEquals("plan", input.get("permissionMode").getAsString());
            assertEquals("existing", input.get("sessionId").getAsString());
        }
    }

    @Test
    public void failedSelectionIsNotReportedAsAnEmptyChat() {
        JsonObject response = new JsonObject();
        DevinHistoryReader reader = new DevinHistoryReader() {
            @Override
            JsonObject runCommand(String command, JsonObject payload, BooleanSupplier cancellation) {
                return response;
            }
        };
        response.addProperty("success", false);
        response.addProperty("error", "Session already open in another process");
        IllegalStateException failure = assertThrows(IllegalStateException.class,
                () -> reader.getSessionMessages("session", "/project"));
        assertTrue(failure.getMessage().contains("already open"));

        response.addProperty("success", true);
        response.add("messages", new JsonArray());
        assertTrue(reader.getSessionMessages("session", "/project").isEmpty());
    }

    @Test
    public void stderrDiagnosticsCannotSplitALargeTranscriptLine() throws Exception {
        String javaBin = System.getProperty("java.home") + File.separator + "bin" + File.separator + "java";
        ProcessBuilder pb = new ProcessBuilder(javaBin, "-cp", System.getProperty("java.class.path"),
                SplitTranscriptChild.class.getName());

        JsonObject result = new DevinHistoryReader()
                .runProcess(pb, "getSessionMessages", new JsonObject(), () -> false);

        assertNotNull("a transcript interleaved with stderr diagnostics must still parse", result);
        assertTrue(result.get("success").getAsBoolean());
        JsonArray messages = result.getAsJsonArray("messages");
        assertEquals(1, messages.size());
        String text = messages.get(0).getAsJsonObject().getAsJsonObject("message")
                .getAsJsonArray("content").get(0).getAsJsonObject().get("text").getAsString();
        assertEquals(SplitTranscriptChild.TEXT, text);
    }

    public static class SplitTranscriptChild {
        static final String TEXT = "x".repeat(200_000) + "\u2028tail";

        public static void main(String[] args) {
            System.err.println("[DIAG-EXEC] " + "d".repeat(100_000));
            String json = "{\"success\":true,\"messages\":[{\"type\":\"user\",\"message\":{\"role\":\"user\","
                    + "\"content\":[{\"type\":\"text\",\"text\":\"" + TEXT + "\"}]}}]}";
            int mid = json.length() / 2;
            System.out.print(json.substring(0, mid));
            System.out.flush();
            System.err.println("[DIAG-EXEC] Handler completed successfully");
            System.err.flush();
            System.out.println(json.substring(mid));
            System.out.flush();
        }
    }
}
