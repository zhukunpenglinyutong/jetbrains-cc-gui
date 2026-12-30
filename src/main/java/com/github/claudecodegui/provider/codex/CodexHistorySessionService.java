package com.github.claudecodegui.provider.codex;

import com.google.gson.Gson;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.google.gson.JsonStreamParser;
import com.google.gson.stream.JsonReader;
import com.google.gson.stream.JsonToken;
import com.github.claudecodegui.provider.common.HistoryCancellation;
import com.intellij.openapi.diagnostic.Logger;

import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.StringReader;
import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;
import java.util.function.BooleanSupplier;
import java.util.concurrent.CancellationException;
import java.util.stream.Stream;

/**
 * Reads raw Codex session messages and normalizes tool calls for the webview.
 */
class CodexHistorySessionService {

    private static final Logger LOG = Logger.getInstance(CodexHistorySessionService.class);

    private final Path sessionsDir;
    private final Gson gson;

    CodexHistorySessionService(Path sessionsDir, Gson gson) {
        this.sessionsDir = sessionsDir;
        this.gson = gson;
    }

    /**
     * Returns the session transcript as JSON, or null when the rollout file is
     * missing. A missing file is an expected stale-session state (rollouts can
     * be pruned by the CLI or removed externally), so callers turn null into a
     * history-missing signal instead of an empty-but-successful transcript.
     */
    String getSessionMessagesAsJson(String sessionId) {
        List<CodexHistoryReader.CodexMessage> messages = new ArrayList<>();
        Path sessionFile;
        try {
            sessionFile = findSessionFile(sessionId, () -> false, true);
        } catch (IOException e) {
            LOG.error("[CodexHistoryReader] Failed to locate session file: " + e.getMessage(), e);
            return gson.toJson(messages);
        }
        if (sessionFile == null) {
            LOG.info("[CodexHistoryReader] Codex session file is missing (pruned by the CLI or never persisted): "
                    + sessionId);
            return null;
        }

        try {
            readSessionFile(sessionFile, () -> false, false, messages::add);
            return gson.toJson(messages);
        } catch (Exception e) {
            LOG.error("[CodexHistoryReader] Failed to read session messages: " + e.getMessage(), e);
            return gson.toJson(new ArrayList<>());
        }
    }

    int forEachSessionMessage(String sessionId,
                              Consumer<CodexHistoryReader.CodexMessage> consumer) throws IOException {
        return forEachSessionMessage(sessionId, () -> false, consumer);
    }

    int forEachSessionMessage(String sessionId, BooleanSupplier cancellation,
                              Consumer<CodexHistoryReader.CodexMessage> consumer) throws IOException {
        return forEachSessionMessage(sessionId, cancellation, false, consumer);
    }

    int forEachSessionMessage(String sessionId, BooleanSupplier cancellation, boolean strict,
                              Consumer<CodexHistoryReader.CodexMessage> consumer) throws IOException {
        checkCancellation(cancellation);
        Path sessionFile = findSessionFile(sessionId, cancellation, true);
        if (sessionFile == null) {
            throw new java.nio.file.NoSuchFileException(sessionId);
        }
        return readSessionFile(sessionFile, cancellation, strict, consumer);
    }

    private int readSessionFile(Path sessionFile, BooleanSupplier cancellation, boolean strict,
                                Consumer<CodexHistoryReader.CodexMessage> consumer) throws IOException {
        int messageCount = 0;
        boolean compressed = CodexRollout.compressed(sessionFile);
        try (BufferedReader reader = CodexRollout.open(sessionFile)) {
            String line;
            while ((line = reader.readLine()) != null) {
                checkCancellation(cancellation);
                if (line.trim().isEmpty()) {
                    continue;
                }

                try {
                    if (strict) {
                        // A best-effort display can skip a damaged line. A backup must never do so.
                        JsonReader json = new JsonReader(new StringReader(line));
                        var message = gson.getAdapter(CodexHistoryReader.CodexMessage.class).read(json);
                        if (message == null || message.type == null || message.payload == null
                                || json.peek() != JsonToken.END_DOCUMENT) {
                            throw new IOException("Invalid Codex transcript record");
                        }
                        consumer.accept(transformFunctionCall(message));
                        messageCount++;
                        continue;
                    }
                    JsonStreamParser lineParser = new JsonStreamParser(line);
                    while (lineParser.hasNext()) {
                        checkCancellation(cancellation);
                        JsonElement element = lineParser.next();
                        CodexHistoryReader.CodexMessage message = gson.fromJson(
                                element, CodexHistoryReader.CodexMessage.class);
                        if (message != null) {
                            consumer.accept(transformFunctionCall(message));
                            messageCount++;
                        }
                    }
                } catch (CancellationException e) {
                    throw e;
                } catch (Exception e) {
                    if (strict || compressed) {
                        throw new IOException("Invalid Codex transcript", e);
                    }
                    LOG.debug("[CodexHistoryReader] Failed to parse message: " + e.getMessage());
                }
            }
        }
        return messageCount;
    }

    int forEachSessionMessage(Path file, long offset, long end,
                              BooleanSupplier active,
                              Consumer<CodexHistoryReader.CodexMessage> consumer) throws IOException {
        return this.forEachSessionMessage(file, offset, end, active, null, consumer);
    }

    int forEachSessionMessage(Path file, long offset, long end,
                              BooleanSupplier active, Consumer<ByteBuffer> sourceBytesObserver,
                              Consumer<CodexHistoryReader.CodexMessage> consumer) throws IOException {
        int count = 0;
        try (var input = Files.newInputStream(file)) {
            input.skipNBytes(offset);
            ByteArrayOutputStream line = new ByteArrayOutputStream();
            byte[] buffer = new byte[8192];
            long remaining = end - offset;
            while (remaining > 0) {
                if (!active.getAsBoolean()) {
                    throw new CancellationException("Stale Codex history request");
                }
                int length = input.read(buffer, 0, (int) Math.min(buffer.length, remaining));
                if (length < 0) {
                    throw new IOException("Codex history changed while reading");
                }
                if (sourceBytesObserver != null) {
                    sourceBytesObserver.accept(ByteBuffer.wrap(buffer, 0, length).asReadOnlyBuffer());
                }
                remaining -= length;
                int segmentStart = 0;
                for (int position = 0; position < length; position++) {
                    if (buffer[position] == '\n') {
                        line.write(buffer, segmentStart, position - segmentStart);
                        count += parseLine(line.toString(StandardCharsets.UTF_8), active, consumer);
                        line.reset();
                        segmentStart = position + 1;
                    }
                }
                line.write(buffer, segmentStart, length - segmentStart);
            }
            if (line.size() > 0) {
                count += parseLine(line.toString(StandardCharsets.UTF_8), active, consumer);
            }
        }
        return count;
    }

    private int parseLine(String line, BooleanSupplier active,
                          Consumer<CodexHistoryReader.CodexMessage> consumer) {
        int count = 0;
        JsonStreamParser parser = new JsonStreamParser(line);
        while (true) {
            if (!active.getAsBoolean()) {
                throw new CancellationException("Stale Codex history request");
            }
            CodexHistoryReader.CodexMessage message;
            try {
                if (!parser.hasNext()) {
                    return count;
                }
                message = gson.fromJson(parser.next(), CodexHistoryReader.CodexMessage.class);
                message = transformFunctionCall(message);
            } catch (RuntimeException exception) {
                LOG.debug("[CodexHistoryReader] Failed to parse message: " + exception.getMessage());
                return count;
            }
            if (message != null) {
                consumer.accept(message);
                count++;
            }
        }
    }

    Path findSessionFile(String sessionId) throws IOException {
        // Byte-range readers need a seekable, uncompressed file.
        return findSessionFile(sessionId, () -> false, false);
    }

    private Path findSessionFile(String sessionId, BooleanSupplier cancellation, boolean allowCompressed) throws IOException {
        if (!Files.exists(sessionsDir)) {
            return null;
        }

        try (Stream<Path> paths = Files.walk(sessionsDir)) {
            return paths
                    .peek(path -> checkCancellation(cancellation))
                    .filter(path -> allowCompressed || !CodexRollout.compressed(path))
                    .filter(path -> {
                        String name = CodexRollout.plainName(path);
                        return name.equals(sessionId + ".jsonl") || name.endsWith("-" + sessionId + ".jsonl");
                    })
                    .filter(CodexRollout::isPreferredFile)
                    .findFirst()
                    .orElse(null);
        }
    }

    private static void checkCancellation(BooleanSupplier cancellation) {
        HistoryCancellation.check(cancellation);
    }

    private CodexHistoryReader.CodexMessage transformFunctionCall(CodexHistoryReader.CodexMessage msg) {
        if (msg == null || !"response_item".equals(msg.type) || msg.payload == null) {
            return msg;
        }

        JsonObject payload = msg.payload;
        if (!payload.has("type") || !"function_call".equals(payload.get("type").getAsString())) {
            return msg;
        }
        if (!payload.has("name") || !"shell_command".equals(payload.get("name").getAsString())) {
            return msg;
        }
        if (!payload.has("arguments")) {
            return msg;
        }

        try {
            String argumentsStr = payload.get("arguments").getAsString();
            JsonObject arguments = gson.fromJson(argumentsStr, JsonObject.class);

            if (arguments != null && arguments.has("command")) {
                String command = arguments.get("command").getAsString();
                if (isFileViewingCommand(command)) {
                    payload.addProperty("name", "read");
                    LOG.debug("[CodexHistoryReader] Transformed shell_command to read for: " + command);
                }
            }
        } catch (Exception e) {
            LOG.debug("[CodexHistoryReader] Failed to parse arguments: " + e.getMessage());
        }

        return msg;
    }

    private boolean isFileViewingCommand(String command) {
        if (command == null || command.isEmpty()) {
            return false;
        }

        String trimmed = command.trim();
        return trimmed.matches("^(pwd|ls|cat|head|tail|tree|file|stat)\\b.*")
                || trimmed.matches("^sed\\s+-n\\s+.*");
    }
}
