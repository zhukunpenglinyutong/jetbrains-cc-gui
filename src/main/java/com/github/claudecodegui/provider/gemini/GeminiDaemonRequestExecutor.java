package com.github.claudecodegui.provider.gemini;

import com.github.claudecodegui.provider.common.DaemonBridge;
import com.github.claudecodegui.provider.common.MessageCallback;
import com.github.claudecodegui.provider.common.SDKResult;
import com.google.gson.JsonObject;
import com.intellij.openapi.diagnostic.Logger;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/** Sends Gemini commands through the daemon and forwards the existing stream markers. */
class GeminiDaemonRequestExecutor {
    private final Logger log;
    private final GeminiCliBridge bridge;

    GeminiDaemonRequestExecutor(Logger log, GeminiCliBridge bridge) {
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

        CompletableFuture<Boolean> commandFuture = daemon.sendCommand("gemini.send", params,
                new DaemonBridge.DaemonOutputCallback() {
                    @Override
                    public void onLine(String line) {
                        bridge.dispatchDaemonOutputLine(
                                line, callback, result, assistantContent, hadSendError, lastNodeError);
                    }

                    @Override
                    public void onStderr(String text) {
                        log.debug("[GeminiDaemon:stderr] " + text);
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
                });

        return commandFuture.handle((success, error) -> {
            result.finalResult = assistantContent.toString();
            result.messageCount = result.messages.size();
            if (hadSendError.get()) {
                return result;  // The marker parser already delivered the error.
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
                            ? error.getMessage() : "Gemini daemon command failed";
                }
                callback.onError(result.error);
            }
            return result;
        });
    }

    CompletableFuture<GeminiCliBridge.PermissionModeSwitchResult> setPermissionMode(
            DaemonBridge daemon,
            String sessionId,
            String epoch,
            String mode
    ) {
        JsonObject params = new JsonObject();
        if (sessionId != null && !sessionId.isBlank()) {
            params.addProperty("sessionId", sessionId);
        }
        if (epoch != null && !epoch.isBlank()) {
            params.addProperty("runtimeSessionEpoch", epoch);
        }
        params.addProperty("permissionMode", mode != null ? mode : "default");
        AtomicReference<String> status = new AtomicReference<>();
        return daemon.sendCommand("gemini.setPermissionMode", params, new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) { }

            @Override
            public void onStderr(String text) {
                log.debug("[GeminiDaemon:stderr] " + text);
            }

            @Override
            public void onError(String error) {
                log.warn("[Gemini] Live permission mode push failed: " + error);
            }

            @Override
            public void onResult(JsonObject response) {
                if (response.has("result") && response.get("result").isJsonObject()) {
                    JsonObject result = response.getAsJsonObject("result");
                    if (result.has("status") && result.get("status").isJsonPrimitive()) {
                        status.set(result.get("status").getAsString());
                    }
                }
            }

            @Override
            public void onComplete(boolean success) { }
        }).handle((success, error) -> {
            if (error != null || !Boolean.TRUE.equals(success)) {
                if (error != null) {
                    log.warn("[Gemini] Failed to push live permission mode", error);
                }
                return GeminiCliBridge.PermissionModeSwitchResult.FAILED;
            }
            return GeminiCliBridge.PermissionModeSwitchResult.fromProtocolStatus(status.get());
        });
    }

    void abort(DaemonBridge daemon, String turnId) {
        JsonObject params = new JsonObject();
        params.addProperty("turnId", turnId);
        daemon.sendCommand("gemini.abortTurn", params, new DaemonBridge.DaemonOutputCallback() {
            @Override
            public void onLine(String line) { }

            @Override
            public void onStderr(String text) { }

            @Override
            public void onError(String error) {
                log.warn("[Gemini] Failed to cancel " + turnId + ": " + error);
            }

            @Override
            public void onComplete(boolean success) { }
        }).exceptionally(error -> {
            log.warn("[Gemini] Failed to send cancel for " + turnId, error);
            return false;
        });
    }
}
