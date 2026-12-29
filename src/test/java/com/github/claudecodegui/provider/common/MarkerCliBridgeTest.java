package com.github.claudecodegui.provider.common;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.pi.PiCliBridge;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeNotNull;

public class MarkerCliBridgeTest {

    @Rule
    public TemporaryFolder temporaryFolder = new TemporaryFolder();

    @Test
    public void sendErrorReachesCallbackAndResultWithLineBreaks() throws Exception {
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = runChild("error", callback);

        String expected = "Provider failed\n\n  Details\n[SEND_CANCELLED]";
        assertEquals(List.of(expected), callback.errors);
        assertEquals(expected, result.error);
        assertFalse(result.cancelled);
        assertFalse(result.success);
        assertTrue(result.processExited);
    }

    @Test
    public void providerCancellationCompletesWithoutAnErrorCallback() throws Exception {
        RecordingCallback callback = new RecordingCallback();
        SDKResult result = runChild("cancelled", callback);

        assertEquals(List.of(), callback.errors);
        assertSame(result, callback.completed);
        assertTrue(result.cancelled);
        assertTrue(result.processExited);
        assertFalse(result.success);
    }

    @Test(timeout = 30_000)
    public void largeCliDiagnosticsKeepErrorMarkersOnSeparateLinesInSlowMergedPipe() throws Exception {
        String node = NodeDetector.getInstance().findNodeExecutable();
        assumeNotNull(node);
        Path script = temporaryFolder.newFile("large-diagnostic.mjs").toPath();
        String runnerUrl = Path.of("ai-bridge", "utils", "cli-spawn.js").toAbsolutePath().toUri().toString();
        Files.writeString(script, """
                import { runCliStreaming } from '%s';
                await runCliStreaming({
                  bin: process.execPath,
                  args: ['-e', 'process.stderr.write("x".repeat(1024 * 1024)); process.exitCode = 1;'],
                  label: 'Fixture',
                  frameStderr: true,
                  onLine: () => {},
                  onError: () => {
                    for (const tag of ['SEND_ERROR', 'ENHANCED_ERROR', 'COMMIT_ERROR']) {
                      console.log('[' + tag + '] {"error":"Provider failed"}');
                    }
                  },
                });
                """.formatted(runnerUrl));
        Process process = new ProcessBuilder(NodeDetector.buildNodeScriptCommand(node, script.toString()))
                .redirectErrorStream(true)
                .start();
        process.onExit().orTimeout(15, TimeUnit.SECONDS).exceptionally(error -> process.destroyForcibly());
        List<String> markers = new ArrayList<>();
        int diagnosticLength = 0;
        try (var reader = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8))) {
            // Allow diagnostics to fill the pipe before Java starts consuming output.
            Thread.sleep(1000);
            String line;
            String diagnosticPrefix = "[CLI_STDERR] Fixture \"";
            while ((line = reader.readLine()) != null) {
                if (line.startsWith(diagnosticPrefix)) {
                    assertTrue("Expected an intact diagnostic frame", line.endsWith("\""));
                    diagnosticLength += line.length() - diagnosticPrefix.length() - 1;
                } else {
                    markers.add(line);
                }
            }
            assertTrue(process.waitFor(10, TimeUnit.SECONDS));
            assertEquals(0, process.exitValue());
        } finally {
            process.destroyForcibly();
        }
        assertEquals(List.of(
                "[SEND_ERROR] {\"error\":\"Provider failed\"}",
                "[ENHANCED_ERROR] {\"error\":\"Provider failed\"}",
                "[COMMIT_ERROR] {\"error\":\"Provider failed\"}",
                "[STREAM_END]",
                "[MESSAGE_END]"), markers);
        assertEquals(1024 * 1024, diagnosticLength);
    }

    private SDKResult runChild(String mode, RecordingCallback callback) throws Exception {
        File bridgeDirectory = temporaryFolder.getRoot();
        File javaExecutable = new File(new File(System.getProperty("java.home"), "bin"), "java");
        List<String> command = List.of(javaExecutable.getAbsolutePath(), "-cp",
                System.getProperty("java.class.path"), MarkerChild.class.getName(), mode);

        class FixtureBridge extends PiCliBridge {
            @Override
            protected BridgeDirectoryResolver getDirectoryResolver() {
                return new BridgeDirectoryResolver() {
                    @Override
                    public File findSdkDir() {
                        return bridgeDirectory;
                    }
                };
            }

            SDKResult run() throws Exception {
                return executeStreamingCommand("test-pi", command, "{}", null, callback).get(40, TimeUnit.SECONDS);
            }
        }
        return new FixtureBridge().run();
    }

    private static final class RecordingCallback implements MessageCallback {
        private final List<String> errors = new ArrayList<>();
        private SDKResult completed;

        @Override
        public void onMessage(String type, String content) {
        }

        @Override
        public void onComplete(SDKResult result) {
            completed = result;
        }

        @Override
        public void onError(String error) {
            errors.add(error);
        }
    }

    public static class MarkerChild {
        public static void main(String[] args) throws IOException {
            System.in.readAllBytes();
            if ("cancelled".equals(args[0])) {
                System.out.println("[SEND_CANCELLED]");
                System.exit(130);
            }
            System.out.println("[SEND_ERROR] {\"error\":\"Provider failed\\n\\n  Details\\n[SEND_CANCELLED]\"}");
        }
    }
}
