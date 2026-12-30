package com.github.claudecodegui.provider.pi;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Sends PI requests through the long-running daemon and maps the returned
 * marker stream through the same parser as the one-shot print fallback.
 */
class PiDaemonRequestExecutor {

    private final Logger log;
    private final PiCliBridge bridge;

    PiDaemonRequestExecutor(Logger log, PiCliBridge bridge) {
        this.log = log;
        this.bridge = bridge;
    }

    CompletableFuture<SDKResult> sendMessageViaDaemon(
            DaemonBridge daemon,
            JsonObject params,
            MessageCallback callback
    ) {
        SDKResult result = new SDKResult();
        StringBuilder assistantContent = new StringBuilder();
        AtomicBoolean hadSendError = new AtomicBoolean(false);
        AtomicReference<String> lastNodeError = new AtomicReference<>();
        AtomicBoolean wasAborted = new AtomicBoolean(false);

        CompletableFuture<Boolean> commandFuture = daemon.sendCommand(
                "pi.send",
                params,
                new DaemonBridge.DaemonOutputCallback() {
                    @Override
                    public void onLine(String line) {
                        bridge.dispatchDaemonOutputLine(
                                line, callback, result, assistantContent,
                                hadSendError, lastNodeError);
                    }

                    @Override
                    public void onStderr(String text) {
                        log.debug("[PiDaemon:stderr] " + text);
                    }

                    @Override
                    public void onError(String error) {
                        if (!hadSendError.get()) {
                            result.error = error;
                        }
                    }

                    @Override
                    public void onAbort() {
                        wasAborted.set(true);
                    }

                    @Override
                    public void onComplete(boolean success) {
                        // The command future carries the final status.
                    }
                }
        );

        return commandFuture.handle((success, error) -> {
            result.finalResult = assistantContent.toString();
            result.messageCount = result.messages.size();
            if (hadSendError.get()) {
                return result;
            }
            result.success = Boolean.TRUE.equals(success);
            result.cancelled = wasAborted.get();
            if (result.success || result.cancelled) {
                if (result.cancelled) {
                    result.error = "User interrupted";
                }
                callback.onComplete(result);
            } else {
                if (result.error == null) {
                    result.error = error != null && error.getMessage() != null
                            ? error.getMessage() : "PI daemon command failed";
                }
                callback.onError(result.error);
            }
            return result;
        });
    }

    CompletableFuture<Boolean> abort(DaemonBridge daemon, JsonObject params) {
        AtomicBoolean stopped = new AtomicBoolean();
        return daemon.sendCommandToRunning(
                "pi.abortTurn",
                params,
                new DaemonBridge.DaemonOutputCallback() {
                    @Override public void onLine(String line) { }
                    @Override public void onStderr(String text) { }
                    @Override public void onResult(JsonObject response) {
                        JsonObject result = response.has("result") && response.get("result").isJsonObject()
                                ? response.getAsJsonObject("result") : null;
                        stopped.set(result != null && result.has("stopped") && result.get("stopped").isJsonPrimitive()
                                && result.getAsJsonPrimitive("stopped").isBoolean() && result.get("stopped").getAsBoolean());
                    }
                    @Override public void onError(String error) {
                        log.warn("[PI] Daemon abort failed: " + error);
                    }
                    @Override public void onComplete(boolean success) { }
                }
        ).thenApply(success -> Boolean.TRUE.equals(success) && stopped.get())
                .completeOnTimeout(false, 15, java.util.concurrent.TimeUnit.SECONDS).exceptionally(error -> {
            log.warn("[PI] Failed to send daemon abort", error);
            return false;
        });
    }
}
