package com.github.claudecodegui.provider.common;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.provider.pi.PiCliBridge;
import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertTrue;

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
