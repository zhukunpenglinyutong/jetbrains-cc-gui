package com.github.claudecodegui.handler.provider;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.provider.codex.CodexSDKBridge;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.github.claudecodegui.util.JsUtils;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;

import java.util.Objects;
import java.util.concurrent.TimeUnit;

/** Conversation-only supplier selection; never mutates the globally active supplier. */
final class SessionSupplierOperations {
    private static final String CHECK_FAILED = "CODEX_PROVIDER_CHECK_FAILED";
    private final HandlerContext context;
    private final Gson gson = new Gson();

    SessionSupplierOperations(HandlerContext context) {
        this.context = context;
    }

    private static final class SelectionException extends RuntimeException {
        private SelectionException(String message) {
            super(message);
        }
    }

    void handle(String content, boolean selecting) {
        JsonObject reply = new JsonObject();
        try {
            JsonObject request = gson.fromJson(content, JsonObject.class);
            String engine = SessionSupplierCatalog.text(request, "provider");
            reply.addProperty("provider", engine);
            reply.addProperty("requestId", SessionSupplierCatalog.text(request, "requestId"));
            var session = context.getSession();
            if (session == null || !engine.equals(session.getProvider()) || !SessionSupplierCatalog.supports(engine)) {
                throw new SelectionException("Session engine changed; refresh the supplier selection.");
            }
            SessionState state = session.getState();
            CodexSelection pending = null;
            synchronized (state.getMessageStateLock()) {
                if (!engine.equals(state.getProvider()) || context.getSession() != session) {
                    throw new SelectionException("Session engine changed; refresh the supplier selection.");
                }
                if (selecting) {
                    String expectedSession = request.has("sessionId") && !request.get("sessionId").isJsonNull()
                            ? request.get("sessionId").getAsString() : null;
                    if (!Objects.equals(expectedSession, state.getSessionId())
                            || !state.getRuntimeSessionEpoch().equals(SessionSupplierCatalog.text(request, "bindingToken"))) {
                        throw new SelectionException("Session changed; refresh the supplier selection.");
                    }
                    String id = SessionSupplierCatalog.text(request, "supplierId");
                    if ("codex".equals(engine) && !Objects.equals(id, state.getSupplierId(engine))) {
                        if (expectedSession != null && !expectedSession.isBlank()) {
                            pending = new CodexSelection(state, state.getChannelId(), state.getRuntimeSessionEpoch(),
                                    expectedSession, state.getCwd(), state.getSupplierId(engine), id,
                                    context.getSessionTransitionGeneration());
                        } else if (state.isBusy() || state.getExecutionState().hasLiveTurn()) {
                            // The first turn has chosen a supplier but has no thread to validate yet.
                            reply.addProperty("errorCode", CHECK_FAILED);
                            throw new SelectionException("Wait for Codex to create the conversation and try again.");
                        }
                    }
                    if (pending == null && !SessionSupplierCatalog.available(context.getSettingsService(), engine, id)) {
                        throw new SelectionException("This supplier is unavailable. Select a configured supplier.");
                    }
                    if (request.has("thinkingEnabled")) {
                        if (!"claude".equals(engine) || !request.get("thinkingEnabled").isJsonPrimitive()
                                || !request.getAsJsonPrimitive("thinkingEnabled").isBoolean()) {
                            throw new SelectionException("Invalid thinking setting.");
                        }
                        boolean enabled = request.get("thinkingEnabled").getAsBoolean();
                        if (SessionSupplierCatalog.isNativeMode(id)) {
                            context.getSettingsService().setAlwaysThinkingEnabledInClaudeSettings(enabled);
                        } else if (!context.getSettingsService().setAlwaysThinkingEnabledInProvider(id, enabled)) {
                            throw new SelectionException("This supplier is unavailable. Select a configured supplier.");
                        }
                    }
                    if (pending == null) {
                        state.setSupplierId(engine, id);
                        context.sessionPreferencesChanged();
                    }
                }
                if (pending == null) {
                    addState(reply, state, engine);
                }
            }
            if (pending != null) {
                validateCodexSelection(pending, reply);
                return;
            }
            String defaultId = SessionSupplierCatalog.defaultId(context.getSettingsService(), engine);
            JsonObject selected = addSuppliers(reply, engine, defaultId);
            if ("claude".equals(engine)) {
                JsonObject modelEnv = new JsonObject();
                boolean thinking = true;
                JsonObject settings = new JsonObject();
                String selectedId = SessionSupplierCatalog.text(reply, "supplierId");
                if (SessionSupplierCatalog.isNativeMode(selectedId)) {
                    // Virtual login entries contain no settings. Read native configuration only while authorized.
                    if (selected != null && selectedId.equals(defaultId)) {
                        JsonObject nativeSettings = context.getSettingsService().readClaudeSettings();
                        if (nativeSettings != null) {
                            settings = nativeSettings;
                        }
                    }
                } else if (selected != null && selected.has("settingsConfig") && selected.get("settingsConfig").isJsonObject()) {
                    settings = selected.getAsJsonObject("settingsConfig");
                }
                if (!settings.isEmpty()) {
                    if (settings.has("alwaysThinkingEnabled") && settings.get("alwaysThinkingEnabled").isJsonPrimitive()
                            && settings.getAsJsonPrimitive("alwaysThinkingEnabled").isBoolean()) {
                        thinking = settings.get("alwaysThinkingEnabled").getAsBoolean();
                    }
                    if (settings.has("env") && settings.get("env").isJsonObject()) {
                        JsonObject env = settings.getAsJsonObject("env");
                        for (String key : new String[]{"ANTHROPIC_MODEL", "CLAUDE_CODE_MODEL_CAPABILITIES", "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME",
                                "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME", "ANTHROPIC_DEFAULT_SONNET_MODEL",
                                "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME"}) {
                            if (env.has(key) && env.get(key).isJsonPrimitive() && env.getAsJsonPrimitive(key).isString()) {
                                modelEnv.add(key, env.get(key).deepCopy());
                            }
                        }
                    }
                }
                reply.add("modelMappingEnv", modelEnv);
                reply.addProperty("thinkingEnabled", thinking);
                reply.add("modelCatalog", modelCatalog(settings));
            }
        } catch (Exception error) {
            reply.addProperty("error", error instanceof SelectionException ? error.getMessage()
                    : "Could not read conversation suppliers. Refresh and try again.");
        }
        context.callJavaScript("window.onSessionSuppliers", context.escapeJs(gson.toJson(reply)));
    }

    private record CodexSelection(SessionState state, String channel, String epoch, String thread,
                                  String cwd, String previous, String target, long generation) {
        boolean current(HandlerContext context) {
            var session = context.getSession();
            return !context.isDisposed() && !context.isSessionTransitionPending()
                    && generation == context.getSessionTransitionGeneration()
                    && session != null && session.getState() == state && "codex".equals(state.getProvider())
                    && Objects.equals(channel, state.getChannelId()) && epoch.equals(state.getRuntimeSessionEpoch())
                    && thread.equals(state.getSessionId()) && Objects.equals(cwd, state.getCwd())
                    && Objects.equals(previous, state.getSupplierId("codex"));
        }
    }

    private void validateCodexSelection(CodexSelection selection, JsonObject reply) {
        var bridge = context.getCodexSDKBridge();
        if (bridge == null || context.isSessionTransitionPending()) {
            reply.addProperty("errorCode", CHECK_FAILED);
            throw new SelectionException("Could not check the Codex supplier. Try again.");
        }
        HandlerContext.JsSender sender = context.captureJavaScriptExecutor();
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(20);
        bridge.validateSupplier(selection.channel(), selection.epoch(), selection.thread(), selection.cwd(), selection.target())
                .thenApplyAsync(result -> checkResult(result, selection.target()), CodexSDKBridge.codexControlExecutor())
                .orTimeout(20, TimeUnit.SECONDS)
                .whenCompleteAsync((checked, failure) -> {
                    String code = failure == null ? checked.errorCode() : CHECK_FAILED;
                    if (code == null) {
                        var state = selection.state();
                        synchronized (state.getMessageStateLock()) {
                            if (selection.current(context) && System.nanoTime() - deadline < 0) {
                                state.setSupplierId("codex", selection.target());
                                context.sessionPreferencesChanged();
                                addState(reply, state, "codex");
                                reply.add("suppliers", checked.suppliers());
                            } else {
                                code = CHECK_FAILED;
                            }
                        }
                    }
                    if (code != null) {
                        reply.addProperty("errorCode", code);
                        reply.addProperty("error", "Could not switch the Codex supplier. The selection is unchanged.");
                    }
                    sender.send(JsUtils.buildJsCall("window.onSessionSuppliers", JsUtils.escapeJs(gson.toJson(reply))));
                }, CodexSDKBridge.codexControlExecutor());
    }

    private record CheckedSuppliers(JsonArray suppliers, String errorCode) {}

    private CheckedSuppliers checkResult(JsonObject result, String target) {
        var supported = result == null ? null : result.get("supported");
        if (supported == null || !supported.isJsonPrimitive() || !supported.getAsJsonPrimitive().isBoolean()
                || !supported.getAsBoolean() || result.has("error") || result.has("errorCode")) {
            String code = result == null ? "" : string(result, "errorCode");
            return new CheckedSuppliers(null, switch (code) {
                case "CODEX_PROVIDER_SWITCH_UNSUPPORTED", "CODEX_PROVIDER_HEADERS_CONFLICT" -> code;
                default -> CHECK_FAILED;
            });
        }
        // Recheck availability before committing. The supplier may have been deleted
        // or lost native authorization while the daemon was checking the thread.
        try {
            JsonObject snapshot = new JsonObject();
            snapshot.addProperty("supplierId", target);
            String defaultId = SessionSupplierCatalog.defaultId(context.getSettingsService(), "codex");
            JsonObject selected = addSuppliers(snapshot, "codex", defaultId);
            if (selected != null && available("codex", selected, defaultId)) {
                return new CheckedSuppliers(snapshot.getAsJsonArray("suppliers"), null);
            }
        } catch (java.io.IOException ignored) {
            // Configuration diagnostics may contain credentials.
        }
        return new CheckedSuppliers(null, CHECK_FAILED);
    }

    private static void addState(JsonObject reply, SessionState state, String engine) {
        reply.addProperty("supplierId", state.getSupplierId(engine));
        reply.addProperty("activeSupplierId", state.getRuntimeSupplierId(engine));
        reply.addProperty("busy", state.isBusy() || state.getExecutionState().hasLiveTurn());
        reply.addProperty("sessionId", state.getSessionId());
        reply.addProperty("bindingToken", state.getRuntimeSessionEpoch());
    }

    private static boolean available(String engine, JsonObject entry, String defaultId) {
        String id = SessionSupplierCatalog.text(entry, "id");
        return SessionSupplierCatalog.supportsConfiguration(engine, entry)
                && (!SessionSupplierCatalog.isNativeMode(id) || id.equals(defaultId));
    }

    private JsonObject addSuppliers(JsonObject reply, String engine, String defaultId) throws java.io.IOException {
        JsonArray entries = new JsonArray();
        JsonObject selected = null;
        for (JsonObject provider : SessionSupplierCatalog.providers(context.getSettingsService(), engine)) {
            String id = SessionSupplierCatalog.text(provider, "id");
            if (id.equals(SessionSupplierCatalog.text(reply, "supplierId"))) {
                selected = provider;
            }
            JsonObject safe = new JsonObject();
            safe.addProperty("id", id);
            String name = SessionSupplierCatalog.text(provider, "name");
            safe.addProperty("name", name.isBlank() ? id : name);
            safe.addProperty("available", available(engine, provider, defaultId));
            entries.add(safe);
        }
        reply.add("suppliers", entries);
        return selected;
    }

    /** Match the native picker contract while returning display fields only. */
    private static JsonObject modelCatalog(JsonObject settings) {
        JsonObject picker = settings.has("modelPicker") && settings.get("modelPicker").isJsonObject()
                ? settings.getAsJsonObject("modelPicker") : new JsonObject();
        JsonArray models = new JsonArray();
        java.util.Map<String, JsonObject> modelsById = new java.util.HashMap<>();
        boolean hasOptions = picker.has("options") && picker.get("options").isJsonArray();
        if (hasOptions) {
            for (var value : picker.getAsJsonArray("options")) {
                if (!value.isJsonObject()) {
                    continue;
                }
                JsonObject option = value.getAsJsonObject();
                String rawModel = string(option, "model").trim();
                String id = rawModel.replaceAll("(?i)\\[1m\\]$", "");
                if (id.isEmpty()) {
                    continue;
                }
                JsonObject existing = modelsById.get(id);
                if (existing != null) {
                    if (!rawModel.equals(id)) {
                        existing.addProperty("supports1MContext", true);
                    }
                    continue;
                }
                JsonObject model = new JsonObject();
                model.addProperty("id", id);
                String label = string(option, "label").trim();
                model.addProperty("label", label.isEmpty() ? id : label);
                model.addProperty("supports1MContext", !rawModel.equals(id));
                if (option.has("description") && option.get("description").isJsonPrimitive()
                        && option.getAsJsonPrimitive("description").isString()) {
                    model.addProperty("description", option.get("description").getAsString());
                }
                models.add(model);
                modelsById.put(id, model);
            }
        }
        JsonObject env = settings.has("env") && settings.get("env").isJsonObject() ? settings.getAsJsonObject("env") : new JsonObject();
        String defaultModel = null;
        for (String candidate : new String[]{string(settings, "model"), string(env, "ANTHROPIC_MODEL"), string(env, "ANTHROPIC_DEFAULT_SONNET_MODEL")}) {
            if (!candidate.isBlank()) {
                defaultModel = candidate.trim().replaceAll("(?i)\\[1m\\]$", "");
                break;
            }
        }
        if (!modelsById.containsKey(defaultModel)) {
            defaultModel = models.isEmpty() ? null : models.get(0).getAsJsonObject().get("id").getAsString();
        }
        JsonObject catalog = new JsonObject();
        catalog.add("models", models);
        catalog.addProperty("defaultModel", defaultModel);
        catalog.addProperty("replaceBuiltInOptions", hasOptions && picker.has("replaceBuiltInOptions")
                && picker.get("replaceBuiltInOptions").isJsonPrimitive() && picker.getAsJsonPrimitive("replaceBuiltInOptions").isBoolean()
                && picker.get("replaceBuiltInOptions").getAsBoolean());
        return catalog;
    }

    private static String string(JsonObject object, String key) {
        return object.has(key) && object.get(key).isJsonPrimitive() && object.getAsJsonPrimitive(key).isString()
                ? object.get(key).getAsString() : "";
    }
}
