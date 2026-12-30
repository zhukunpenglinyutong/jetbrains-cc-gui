package com.github.claudecodegui.handler.provider;

import com.github.claudecodegui.handler.core.BaseMessageHandler;
import com.github.claudecodegui.handler.core.HandlerContext;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.intellij.openapi.application.ApplicationManager;

import java.io.IOException;

/**
 * Provider management message handler.
 * Handles provider CRUD operations and switching.
 * Supports both Claude and Codex providers.
 */
public class ProviderHandler extends BaseMessageHandler {

    private static final String[] SUPPORTED_TYPES = {
            "get_session_suppliers",
            "set_session_supplier",
            "provider_backup",
            // Claude provider operations
            "get_providers",
            "get_claude_model_catalog",
            "get_thinking_enabled",
            "set_thinking_enabled",
            "add_provider",
            "update_provider",
            "delete_provider",
            "switch_provider",
            "get_active_provider",
            "preview_cc_switch_import",
            "open_file_chooser_for_cc_switch",
            "save_imported_providers",
            "sort_providers",
            // Codex provider operations
            "get_codex_providers",
            "get_current_codex_config",
            "add_codex_provider",
            "update_codex_provider",
            "delete_codex_provider",
            "switch_codex_provider",
            "revoke_codex_local_config_authorization",
            "get_active_codex_provider",
            "sort_codex_providers",
            "preview_codex_cc_switch_import",
            "open_file_chooser_for_codex_cc_switch",
            "save_imported_codex_providers"
    };

    private final ClaudeProviderOperations claudeOps;
    private final CodexProviderOperations codexOps;
    private final ProviderImportExportSupport importExportSupport;
    private final ProviderOrderingService orderingService;
    private final ProviderBackupSupport backupSupport;

    public ProviderHandler(HandlerContext context) {
        super(context);
        this.claudeOps = new ClaudeProviderOperations(context);
        this.codexOps = new CodexProviderOperations(context);
        this.importExportSupport = new ProviderImportExportSupport(context, claudeOps, codexOps);
        this.orderingService = new ProviderOrderingService(context, claudeOps, codexOps);
        this.backupSupport = new ProviderBackupSupport(context);
    }

    @Override
    public String[] getSupportedTypes() {
        return SUPPORTED_TYPES;
    }

    @Override
    public boolean handle(String type, String content) {
        switch (type) {
            case "get_session_suppliers":
            case "set_session_supplier":
                new SessionSupplierOperations(context).handle(content, "set_session_supplier".equals(type));
                return true;
            case "provider_backup":
                backupSupport.handle(content);
                return true;
            // Claude provider operations
            case "get_claude_model_catalog":
                loadModelCatalog(content);
                return true;
            case "get_providers":
                claudeOps.handleGetProviders();
                return true;
            case "get_thinking_enabled":
                claudeOps.handleGetThinkingEnabled();
                return true;
            case "set_thinking_enabled":
                claudeOps.handleSetThinkingEnabled(content);
                return true;
            case "add_provider":
                claudeOps.handleAddProvider(content);
                return true;
            case "update_provider":
                claudeOps.handleUpdateProvider(content);
                return true;
            case "delete_provider":
                claudeOps.handleDeleteProvider(content);
                return true;
            case "switch_provider":
                claudeOps.handleSwitchProvider(content);
                return true;
            case "get_active_provider":
                claudeOps.handleGetActiveProvider();
                return true;
            case "preview_cc_switch_import":
                importExportSupport.handlePreviewCcSwitchImport();
                return true;
            case "open_file_chooser_for_cc_switch":
                importExportSupport.handleOpenFileChooserForCcSwitch();
                return true;
            case "save_imported_providers":
                importExportSupport.handleSaveImportedProviders(content);
                return true;
            case "sort_providers":
                orderingService.handleSortProviders(content);
                return true;
            // Codex provider operations
            case "get_codex_providers":
                codexOps.handleGetCodexProviders();
                return true;
            case "get_current_codex_config":
                codexOps.handleGetCurrentCodexConfig();
                return true;
            case "add_codex_provider":
                codexOps.handleAddCodexProvider(content);
                return true;
            case "update_codex_provider":
                codexOps.handleUpdateCodexProvider(content);
                return true;
            case "delete_codex_provider":
                codexOps.handleDeleteCodexProvider(content);
                return true;
            case "switch_codex_provider":
                codexOps.handleSwitchCodexProvider(content);
                return true;
            case "revoke_codex_local_config_authorization":
                codexOps.handleRevokeCodexLocalConfigAuthorization(content);
                return true;
            case "get_active_codex_provider":
                codexOps.handleGetActiveCodexProvider();
                return true;
            case "sort_codex_providers":
                orderingService.handleSortCodexProviders(content);
                return true;
            // Codex cc-switch import operations
            case "preview_codex_cc_switch_import":
                importExportSupport.handlePreviewCodexCcSwitchImport();
                return true;
            case "open_file_chooser_for_codex_cc_switch":
                importExportSupport.handleOpenFileChooserForCodexCcSwitch();
                return true;
            case "save_imported_codex_providers":
                importExportSupport.handleSaveImportedCodexProviders(content);
                return true;
            default:
                return false;
        }
    }

    private void loadModelCatalog(String content) {
        HandlerContext.JsSender sender = context.captureJavaScriptExecutor();
        ApplicationManager.getApplication().executeOnPooledThread(() -> {
            if (context.isDisposed()) {
                return;
            }
            JsonObject result = new JsonObject();
            String requestId;
            try {
                JsonObject input = JsonParser.parseString(content).getAsJsonObject();
                requestId = input.get("requestId").getAsString();
                if (!requestId.matches("[a-zA-Z0-9-]{1,80}")) {
                    return;
                }
                try {
                    result = ClaudeModelCatalog.fetch(input.get("base").getAsString(), input.get("token").getAsString());
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                    return;
                } catch (IOException | RuntimeException ignored) {
                    // Never log or return provider errors, request headers or credentials.
                }
            } catch (RuntimeException invalid) {
                return;
            }
            result.addProperty("requestId", requestId);
            if (!context.isDisposed()) {
                sender.send("window.dispatchEvent(new CustomEvent('claude-model-catalog', {detail: "
                        + result + "}));");
            }
        });
    }
}
