package com.github.claudecodegui.provider.devin;

import com.github.claudecodegui.bridge.BridgeDirectoryResolver;
import com.github.claudecodegui.bridge.EnvironmentConfigurator;
import com.github.claudecodegui.bridge.NodeDetector;
import com.github.claudecodegui.provider.common.HistoryCancellation;
import com.github.claudecodegui.startup.BridgePreloader;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.CancellationException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;

/**
 * Reads Devin CLI session history through one-shot channel-manager commands
 * ({@code node channel-manager.js devin listSessions | getSessionMessages |
 * deleteSession}).
 *
 * <p>Devin keeps its sessions in its own store; the Node side talks to it over
 * ACP ({@code session/list}, {@code session/load} replay, {@code session/delete}),
 * so nothing here touches Devin's files. Parameters go over stdin (gated by
 * {@code DEVIN_USE_STDIN=true}); each command prints one result JSON line.
 */
public class DevinHistoryReader {

    private static final Logger LOG = Logger.getInstance(DevinHistoryReader.class);
    private static final String CHANNEL_SCRIPT = "channel-manager.js";
    private static final String PROVIDER = "devin";
    private static final long TIMEOUT_SECONDS = 120L;
    /** Transcripts can be large; the cap only guards against a runaway child. */
    private static final int MAX_OUTPUT_CHARS = 16_000_000;
    private static final int MAX_STDERR_CHARS = 8_192;

    private final Gson gson = new Gson();
    private final NodeDetector nodeDetector = NodeDetector.getInstance();
    private final EnvironmentConfigurator envConfigurator = new EnvironmentConfigurator();

    /** {@code {success, sessions: [...], sessionCount, provider: "devin"}}. */
    public String getSessionsForProjectAsJson(String projectPath) {
        try {
            JsonObject stdin = new JsonObject();
            stdin.addProperty("cwd", projectPath != null ? projectPath : "");
            JsonObject result = runCommand("listSessions", stdin, () -> false);
            if (result == null) {
                return errorJson("No listSessions result from Devin channel-manager");
            }
            return gson.toJson(result);
        } catch (TimeoutException e) {
            return errorJson("Timed out reading Devin sessions");
        } catch (Exception e) {
            LOG.warn("[DevinHistoryReader] Failed to list sessions: " + e.getMessage(), e);
            return errorJson("Failed to read Devin sessions: " + e.getMessage());
        }
    }

    /** Messages of one session as Claude-shaped objects ({@code {type, uuid, timestamp, message}}). */
    public List<JsonObject> getSessionMessages(String sessionId, String cwd) {
        // A failed selection must go through sessionTransitionFailed, not commit a blank transcript.
        return getSessionMessages(sessionId, cwd, () -> false);
    }

    public List<JsonObject> getSessionMessages(String sessionId, String cwd, BooleanSupplier cancellation) {
        try {
            return getSessionMessagesInternal(sessionId, cwd, cancellation);
        } catch (IllegalStateException e) {
            throw e;
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            CancellationException cancellationException = new CancellationException(
                    "History loading was interrupted");
            cancellationException.initCause(e);
            throw cancellationException;
        } catch (Exception e) {
            throw new IllegalStateException("Failed to load Devin session history: " + e.getMessage(), e);
        }
    }

    private List<JsonObject> getSessionMessagesInternal(String sessionId, String cwd,
                                                        BooleanSupplier cancellation) throws Exception {
        JsonObject stdin = new JsonObject();
        stdin.addProperty("sessionId", sessionId != null ? sessionId : "");
        stdin.addProperty("cwd", cwd != null ? cwd : "");
        JsonObject result = runCommand("getSessionMessages", stdin, cancellation);
        if (result == null) {
            throw new IllegalStateException("Devin history returned no response");
        }
        if (!result.has("success") || !result.get("success").getAsBoolean()) {
            String error = result.has("error") && !result.get("error").isJsonNull()
                    ? result.get("error").getAsString() : "unknown error";
            throw new IllegalStateException("Devin history request failed: " + error);
        }
        if (!result.has("messages") || !result.get("messages").isJsonArray()) {
            throw new IllegalStateException("Devin history returned an invalid message response");
        }
        List<JsonObject> messages = new ArrayList<>();
        JsonArray arr = result.getAsJsonArray("messages");
        for (int i = 0; i < arr.size(); i++) {
            HistoryCancellation.check(cancellation);
            if (arr.get(i).isJsonObject()) {
                messages.add(arr.get(i).getAsJsonObject());
            }
        }
        return messages;
    }

    /** Delete one session from Devin's store; true when the command reports success. */
    public boolean deleteSession(String sessionId, String projectPath) {
        try {
            JsonObject stdin = new JsonObject();
            stdin.addProperty("sessionId", sessionId != null ? sessionId : "");
            stdin.addProperty("cwd", projectPath != null ? projectPath : "");
            JsonObject result = runCommand("deleteSession", stdin, () -> false);
            boolean deleted = result != null
                    && result.has("success")
                    && result.get("success").getAsBoolean();
            if (!deleted) {
                LOG.warn("[DevinHistoryReader] deleteSession not confirmed: " + result);
            }
            return deleted;
        } catch (Exception e) {
            LOG.warn("[DevinHistoryReader] Failed to delete session: " + e.getMessage(), e);
            return false;
        }
    }

    JsonObject runCommand(String command, JsonObject stdinPayload, BooleanSupplier cancellation) throws Exception {
        HistoryCancellation.check(cancellation);
        String node = nodeDetector.findNodeExecutable();
        BridgeDirectoryResolver resolver = BridgePreloader.getSharedResolver();
        File bridgeDir = resolver != null ? resolver.findSdkDir() : null;
        if (bridgeDir == null || !bridgeDir.exists()) {
            LOG.warn("[DevinHistoryReader] Bridge directory not ready");
            return null;
        }
        File script = new File(bridgeDir, CHANNEL_SCRIPT);
        if (!script.exists()) {
            LOG.warn("[DevinHistoryReader] channel-manager.js not found");
            return null;
        }

        List<String> cmd = new ArrayList<>(NodeDetector.buildNodeScriptCommand(node, script.getAbsolutePath()));
        cmd.add(PROVIDER);
        cmd.add(command);

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(bridgeDir);
        pb.environment().put("DEVIN_USE_STDIN", "true");
        envConfigurator.updateProcessEnvironment(pb, node);
        DevinCliBridge.prepareStdin(stdinPayload, NodeDetector.isWslPath(node));
        LOG.info("[DevinHistoryReader] Running: " + String.join(" ", cmd));
        return runProcess(pb, command, stdinPayload, cancellation);
    }

    JsonObject runProcess(ProcessBuilder pb, String command, JsonObject stdinPayload,
                          BooleanSupplier cancellation) throws Exception {
        pb.redirectErrorStream(false);
        Process process = pb.start();
        StringBuilder output = new StringBuilder();
        StringBuilder stderrTail = new StringBuilder();
        Thread stdoutReader = readLines(process.getInputStream(), "devin-history-stdout", line -> {
            synchronized (output) {
                if (output.length() < MAX_OUTPUT_CHARS) {
                    output.append(line).append('\n');
                }
            }
        });
        Thread stderrReader = readLines(process.getErrorStream(), "devin-history-stderr", line -> {
            synchronized (stderrTail) {
                stderrTail.append(line).append('\n');
                if (stderrTail.length() > MAX_STDERR_CHARS) {
                    stderrTail.delete(0, stderrTail.length() - MAX_STDERR_CHARS);
                }
            }
        });

        try (OutputStreamWriter writer = new OutputStreamWriter(process.getOutputStream(), StandardCharsets.UTF_8)) {
            writer.write(gson.toJson(stdinPayload != null ? stdinPayload : new JsonObject()));
            writer.flush();
        } catch (Exception e) {
            LOG.warn("[DevinHistoryReader] Failed to write stdin: " + e.getMessage());
        }

        long deadlineNanos = System.nanoTime() + TimeUnit.SECONDS.toNanos(TIMEOUT_SECONDS);
        boolean finished = false;
        try {
            while (!(finished = process.waitFor(100L, TimeUnit.MILLISECONDS))) {
                HistoryCancellation.check(cancellation);
                if (System.nanoTime() >= deadlineNanos) {
                    LOG.warn("[DevinHistoryReader] Timed out running devin " + command + stderrSuffix(stderrTail));
                    throw new TimeoutException("Devin history request timed out");
                }
            }
        } finally {
            if (!finished && process.isAlive()) {
                process.destroyForcibly();
            }
        }
        stdoutReader.join(2000L);
        stderrReader.join(2000L);
        String outputText;
        synchronized (output) {
            outputText = output.toString();
        }
        JsonObject result = extractJsonObject(outputText);
        if (result == null) {
            LOG.warn("[DevinHistoryReader] No JSON output from devin " + command + stderrSuffix(stderrTail));
        }
        return result;
    }

    private static Thread readLines(InputStream stream, String name, Consumer<String> sink) {
        Thread thread = new Thread(() -> {
            try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) {
                    sink.accept(line);
                }
            } catch (Exception ignored) {
            }
        }, name);
        thread.setDaemon(true);
        thread.start();
        return thread;
    }

    private static String stderrSuffix(StringBuilder stderrTail) {
        synchronized (stderrTail) {
            String tail = stderrTail.toString().trim();
            return tail.isEmpty() ? "" : " (stderr: " + tail + ")";
        }
    }

    /** Last parseable JSON object line (channel-manager prints diagnostics first). */
    private JsonObject extractJsonObject(String raw) {
        if (raw == null || raw.isEmpty()) {
            return null;
        }
        // readLines normalizes line endings. Unicode separators are legal inside JSON strings.
        String[] lines = raw.split("\n");
        for (int i = lines.length - 1; i >= 0; i--) {
            String line = lines[i].trim();
            if (!line.startsWith("{") || !line.endsWith("}")) {
                continue;
            }
            try {
                JsonObject obj = gson.fromJson(line, JsonObject.class);
                if (obj != null) {
                    return obj;
                }
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private String errorJson(String message) {
        Map<String, Object> error = new HashMap<>();
        error.put("success", false);
        error.put("error", message);
        error.put("provider", PROVIDER);
        return gson.toJson(error);
    }
}
