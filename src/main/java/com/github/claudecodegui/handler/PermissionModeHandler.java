package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.i18n.ClaudeCodeGuiBundle;
import com.github.claudecodegui.provider.gemini.GeminiCliBridge;
import com.github.claudecodegui.session.ClaudeSession;
import com.github.claudecodegui.session.SessionExecutionOwnership;

import com.google.gson.Gson;
import com.google.gson.JsonObject;
import com.intellij.ide.util.PropertiesComponent;
import com.intellij.openapi.application.ApplicationManager;
import com.intellij.openapi.diagnostic.Logger;

import java.util.concurrent.atomic.AtomicLong;
import java.util.function.Consumer;

/**
 * Handles native auto approval, full auto, and other permission mode get/set operations.
 */
public class PermissionModeHandler {

    private static final Logger LOG = Logger.getInstance(PermissionModeHandler.class);

    static final String PERMISSION_MODE_PROPERTY_KEY = "claude.code.permission.mode";

    private final HandlerContext context;
    private final Gson gson = new Gson();
    private final AtomicLong modeChangeSequence = new AtomicLong();

    public PermissionModeHandler(HandlerContext context) {
        this.context = context;
    }

    private String normalizeModeForCurrentProvider(String mode) {
        String normalized = mode == null ? "default" : mode.trim();
        String provider = this.context.getCurrentProvider();
        if (provider == null || provider.isEmpty()) {
            provider = HandlerContext.DEFAULT_PROVIDER;
        }
        if ("autoEdit".equals(normalized)) {
            normalized = "omp".equals(provider) ? "default" : "acceptEdits";
        }
        // Legacy Gemini "sandbox" permissionMode is now an independent boolean toggle;
        // normalize it for every provider so a stale shared property never leaks to Claude/Codex.
        if ("sandbox".equals(normalized)) {
            return "default";
        }
        if ("auto".equals(normalized)
                && !"claude".equals(provider)
                && !"codex".equals(provider)
                && !"devin".equals(provider)
                && !"gemini".equals(provider)) {
            return "default";
        }
        return normalized;
    }

    /**
     * Get current permission mode.
     */
    public void handleGetMode() {
        try {
            String currentMode = "default";  // Default value (prompt on each tool call)

            // Prefer getting from session first
            if (this.context.getSession() != null) {
                String sessionMode = this.context.getSession().getPermissionMode();
                if (sessionMode != null && !sessionMode.trim().isEmpty()) {
                    currentMode = sessionMode;
                }
            } else {
                // If session does not exist, load from persistent storage
                PropertiesComponent props = PropertiesComponent.getInstance();
                String savedMode = props.getValue(PERMISSION_MODE_PROPERTY_KEY);
                if (savedMode != null && !savedMode.trim().isEmpty()) {
                    // Keep the raw trimmed value here — the legacy autoEdit alias
                    // and per-provider fallbacks are all handled by the shared
                    // normalizeModeForCurrentProvider below, so read and write
                    // paths map the same stored value to the same effective mode.
                    currentMode = savedMode.trim();
                }
            }

            currentMode = normalizeModeForCurrentProvider(currentMode);
            final String modeToSend = currentMode;

            ApplicationManager.getApplication().invokeLater(() -> {
                this.context.callJavaScript("window.onModeReceived", this.context.escapeJs(modeToSend));
            });
        } catch (Exception e) {
            LOG.error("[PermissionModeHandler] Failed to get mode: " + e.getMessage(), e);
        }
    }

    /**
     * Handle set mode request.
     */
    public void handleSetMode(String content) {
        try {
            String mode = content;
            if (content != null && !content.isEmpty()) {
                try {
                    JsonObject json = this.gson.fromJson(content, JsonObject.class);
                    if (json.has("mode")) {
                        mode = json.get("mode").getAsString();
                    }
                } catch (Exception e) {
                    // content itself is the mode
                }
            }

            // Check if session exists
            ClaudeSession session = this.context.getSession();
            if (session != null) {
                boolean gemini = "gemini".equals(session.getProvider());
                // Pass the legacy Gemini selection to SessionState so it also enables terminal isolation.
                boolean legacySandbox = gemini && mode != null && "sandbox".equals(mode.trim());
                session.setPermissionMode(legacySandbox ? "sandbox" : normalizeModeForCurrentProvider(mode));
                String effectiveMode = session.getPermissionMode();
                if (effectiveMode == null || effectiveMode.isEmpty()) {
                    effectiveMode = "default";
                    session.setPermissionMode(effectiveMode);
                }

                if (gemini || "devin".equals(session.getProvider())) {
                    // Provider-specific modes belong to the tab, not the shared default.
                    context.sessionPreferencesChanged();
                } else {
                    PropertiesComponent props = PropertiesComponent.getInstance();
                    props.setValue(PERMISSION_MODE_PROPERTY_KEY, effectiveMode);
                    LOG.info("Saved permission mode to settings: " + effectiveMode);
                }
                if (context.getProject() != null) {
                    com.github.claudecodegui.notifications.ClaudeNotifier.setMode(context.getProject(), effectiveMode);
                }

                // Push the new mode to the live runtime so it takes effect on the
                // next tool call in the current turn, mirroring the TUI's instant
                // mode switch instead of waiting for the next user message.
                pushPermissionModeLive(effectiveMode, session);
            } else {
                LOG.warn("[PermissionModeHandler] WARNING: Session is null! Cannot set permission mode");
            }
        } catch (Exception e) {
            LOG.error("[PermissionModeHandler] Failed to set mode: " + e.getMessage(), e);
        }
    }

    /**
     * Notify the live AI Bridge runtime of a mode change so it applies
     * immediately to the in-progress conversation.
     */
    private void pushPermissionModeLive(String mode, ClaudeSession session) {
        try {
            String provider = this.context.getCurrentProvider();
            if (provider == null || provider.isEmpty()) {
                provider = HandlerContext.DEFAULT_PROVIDER;
            }

            // Claude and Gemini persistent runtimes support hot-swapping the
            // mode on a live session; Codex rebuilds thread options per turn.
            // TODO: implement live permission-mode switch for the Codex provider
            // (verify whether the Codex SDK supports reconfiguring approvalPolicy
            // / sandbox on an active thread without recreating it).
            if (!"claude".equals(provider) && !"gemini".equals(provider)) {
                return;
            }

            String sessionId = session.getSessionId();
            String epoch = session.getRuntimeSessionEpoch();

            if ("claude".equals(provider)) {
                this.context.getClaudeSDKBridge().setPermissionModeLive(sessionId, epoch, mode)
                        .exceptionally(ex -> {
                            LOG.warn("[PermissionModeHandler] Live mode push failed: " + ex.getMessage());
                            return null;
                        });
            } else if (session.getCliBridge("gemini") instanceof GeminiCliBridge geminiBridge) {
                Consumer<String> warning = captureGeminiWarning(session, mode);
                geminiBridge.setPermissionModeLive(sessionId, epoch, mode)
                        .whenComplete((result, error) -> {
                            if (error != null) {
                                LOG.warn("[PermissionModeHandler] Gemini live mode push failed", error);
                            }
                            String key = switch (error == null ? result : GeminiCliBridge.PermissionModeSwitchResult.FAILED) {
                                case DEFERRED_UNTIL_NEXT_TURN -> "toast.geminiPermissionModeDeferred";
                                case NOT_APPLIED, FAILED -> "toast.geminiPermissionModeUnconfirmed";
                                default -> null;
                            };
                            if (key != null) {
                                ApplicationManager.getApplication().invokeLater(() -> warning.accept(ClaudeCodeGuiBundle.message(key)));
                            }
                        });
            }
        } catch (Exception e) {
            LOG.warn("[PermissionModeHandler] Live mode push skipped: " + e.getMessage());
        }
    }

    /** Capture the page, turn and selection before the daemon answers. */
    Consumer<String> captureGeminiWarning(ClaudeSession session, String mode) {
        long sequence = modeChangeSequence.incrementAndGet();
        SessionExecutionOwnership execution = session.getState().currentExecutionOwnership();
        HandlerContext.JsSender reply = context.captureJavaScriptExecutor();
        return message -> {
            if (execution == null || modeChangeSequence.get() != sequence
                    || context.getSession() != session
                    || !"gemini".equals(context.getCurrentProvider())
                    || !"gemini".equals(session.getProvider())
                    || !execution.equals(session.getState().currentExecutionOwnership())
                    || !execution.state().hasLiveTurn()
                    || !mode.equals(session.getPermissionMode())) {
                return;
            }
            reply.send("window.addToast?.(" + gson.toJson(message) + ", 'warning');");
        };
    }
}
