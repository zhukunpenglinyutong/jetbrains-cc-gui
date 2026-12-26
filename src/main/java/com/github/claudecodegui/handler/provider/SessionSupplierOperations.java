package com.github.claudecodegui.handler.provider;

import com.github.claudecodegui.handler.UsagePushService;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.notifications.ClaudeNotifier;
import com.github.claudecodegui.session.SessionState;
import com.github.claudecodegui.settings.SessionSupplierCatalog;
import com.github.claudecodegui.util.TokenUsageUtils;
import com.google.gson.Gson;
import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.intellij.openapi.application.ApplicationManager;

import java.util.List;
import java.util.Objects;

/** Conversation-only supplier selection; never mutates the globally active supplier. */
final class SessionSupplierOperations {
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

    void listCodexModelSuppliers(String requestId) {
        JsonObject reply = new JsonObject();
        reply.addProperty("requestId", requestId);
        JsonArray entries = new JsonArray();
        try {
            for (JsonObject provider : SessionSupplierCatalog.providers(context.getSettingsService(), "codex")) {
                String id = SessionSupplierCatalog.text(provider, "id");
                if (!id.isBlank() && !SessionSupplierCatalog.isNativeMode(id)) {
                    entries.add(supplierEntry(provider, "codex", id, null));
                }
            }
            reply.add("suppliers", entries);
        } catch (Exception error) {
            reply.addProperty("error", true);
        }
        context.callJavaScript("window.onCodexModelSuppliers", context.escapeJs(gson.toJson(reply)));
    }

    private JsonObject supplierEntry(JsonObject provider, String engine, String id, String defaultId) {
        JsonObject entry = new JsonObject();
        entry.addProperty("id", id);
        String name = SessionSupplierCatalog.text(provider, "name");
        entry.addProperty("name", name.isBlank() ? id : name);
        entry.addProperty("available", SessionSupplierCatalog.supportsConfiguration(context.getSettingsService(), engine, provider)
                && (!SessionSupplierCatalog.isNativeMode(id) || id.equals(defaultId)));
        return entry;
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
            List<JsonObject> providers = SessionSupplierCatalog.providers(context.getSettingsService(), engine);
            String defaultId = SessionSupplierCatalog.defaultId(context.getSettingsService(), engine);
            boolean usageChanged = false;
            synchronized (state.getMessageStateLock()) {
                if (!engine.equals(state.getProvider()) || context.getSession() != session || session.getState() != state) {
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
                    if (!SessionSupplierCatalog.available(context.getSettingsService(), engine, id)) {
                        throw new SelectionException("This supplier is unavailable. Select a configured supplier.");
                    }
                    var codexBridge = context.getCodexSDKBridge();
                    if ("codex".equals(engine) && !java.util.Objects.equals(id, state.getSupplierId(engine))
                            && !SessionSupplierCatalog.isNativeMode(id)
                            && !id.equals(SessionSupplierCatalog.defaultId(context.getSettingsService(), engine))
                            && codexBridge != null && codexBridge.hasReservedRecordedProvider(state.getSessionId())) {
                        reply.addProperty("errorCode", "CODEX_PROVIDER_SWITCH_UNSUPPORTED");
                        throw new SelectionException("Keep the current supplier or start a new Codex conversation.");
                    }
                    String modelId = request.has("modelId") ? validateModelSelection(request, engine, id, state) : null;
                    if ("codex".equals(engine) && modelId == null && SessionSupplierCatalog.isNativeMode(id)
                            && request.has("resolveNativeModel") && request.get("resolveNativeModel").getAsBoolean()) {
                        Object configured = new com.github.claudecodegui.settings.CodexSettingsManager(gson)
                                .readConfigToml().get("model");
                        if (!(configured instanceof String name) || name.isBlank()) {
                            throw new SelectionException("Choose a native model before switching to CLI login.");
                        }
                        modelId = name.trim();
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
                    if (modelId != null) {
                        usageChanged = !Objects.equals(state.getSupplierId(engine), id)
                                || !Objects.equals(state.getModel(), modelId);
                    }
                    boolean restoring = request.has("restoreModel") && request.get("restoreModel").getAsBoolean();
                    if (restoring && state.hasExplicitCodexSupplier() && !id.equals(state.getSupplierId(engine))) {
                        throw new SelectionException("Session supplier changed; refresh the supplier selection.");
                    }
                    state.setSupplierId(engine, id, !request.has("modelId") || (restoring && state.hasExplicitCodexSupplier()));
                    if (modelId != null) {
                        state.setModelVerbatim(modelId);
                        context.setCurrentModel(modelId);
                        if (usageChanged) {
                            TokenUsageUtils.clearContextUsageFromSessionMessages(state.getMessagesReference());
                        }
                        reply.addProperty("modelId", modelId);
                    }
                    context.sessionPreferencesChanged();
                }
                if (!selecting && "codex".equals(engine) && request.has("syncModel") && request.get("syncModel").getAsBoolean()) {
                    reply.addProperty("modelId", state.getModel());
                    reply.addProperty("explicitSupplier", state.hasExplicitCodexSupplier());
                }
                reply.addProperty("supplierId", state.getSupplierId(engine));
                reply.addProperty("activeSupplierId", state.getRuntimeSupplierId(engine));
                reply.addProperty("busy", state.isBusy() || state.getExecutionState().hasLiveTurn());
                reply.addProperty("sessionId", state.getSessionId());
                reply.addProperty("bindingToken", state.getRuntimeSessionEpoch());
            }
            if (usageChanged && ApplicationManager.getApplication() != null) {
                new UsagePushService(context).clearUsageDisplay();
                if (context.getProject() != null) {
                    ClaudeNotifier.setModel(context.getProject(), reply.get("modelId").getAsString());
                }
            }
            JsonArray entries = new JsonArray();
            JsonObject selected = null;
            for (JsonObject provider : providers) {
                String id = SessionSupplierCatalog.text(provider, "id");
                if (id.equals(SessionSupplierCatalog.text(reply, "supplierId"))) {
                    selected = provider;
                }
                entries.add(supplierEntry(provider, engine, id, defaultId));
            }
            reply.add("suppliers", entries);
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
                // The provider list is a snapshot captured before the write.
                if (selecting && request.has("thinkingEnabled")) {
                    thinking = request.get("thinkingEnabled").getAsBoolean();
                }
                reply.addProperty("thinkingEnabled", thinking);
                reply.add("modelCatalog", modelCatalog(settings));
            }
        } catch (Exception error) {
            reply.addProperty("error", error instanceof SelectionException ? error.getMessage()
                    : "Could not read conversation suppliers. Refresh and try again.");
        }
        context.callJavaScript("window.onSessionSuppliers", context.escapeJs(gson.toJson(reply)));
    }

    private static String validateModelSelection(JsonObject request, String engine, String supplierId, SessionState state) {
        String modelId = string(request, "modelId").trim();
        if (!"codex".equals(engine) || (SessionSupplierCatalog.isNativeMode(supplierId)
                && !(state.hasExplicitCodexSupplier() && supplierId.equals(state.getSupplierId(engine))))
                || modelId.isEmpty() || modelId.length() > 256 || modelId.chars().anyMatch(Character::isISOControl)
                || request.has("thinkingEnabled")) {
            throw new SelectionException("Invalid bound model selection.");
        }
        if (state.isBusy() || state.getExecutionState().hasLiveTurn()) {
            throw new SelectionException("Wait until the current turn finishes.");
        }
        return modelId;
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
