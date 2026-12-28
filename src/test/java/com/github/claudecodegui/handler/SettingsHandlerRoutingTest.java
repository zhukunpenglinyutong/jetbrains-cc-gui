package com.github.claudecodegui.handler;

import com.github.claudecodegui.handler.core.HandlerContext;
import com.github.claudecodegui.handler.core.MessageDispatcher;
import com.github.claudecodegui.handler.provider.ModelProviderHandler;
import com.github.claudecodegui.settings.CodemossSettingsService;
import com.github.claudecodegui.usage.UsageHandler;
import com.github.claudecodegui.util.LanguageConfigService;
import com.github.claudecodegui.util.ThemeConfigService;
import com.google.gson.JsonParser;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.lang.reflect.Field;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.Set;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertSame;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class SettingsHandlerRoutingTest {
    private static final List<String> DECLARED = List.of(
            "get_mode", "set_mode",
            "set_model", "set_provider",
            "set_reasoning_effort", "set_claude_ultracode",
            "set_gemini_sandbox", "set_codex_fast_mode",
            "set_dsh_preset", "get_node_path",
            "set_node_path", "get_claude_cli_path",
            "set_claude_cli_path", "get_claude_config_dir",
            "set_claude_config_dir", "usage_sync",
            "usage_stop", "usage_export",
            "get_codex_subscription_quota", "get_working_directory",
            "set_working_directory", "get_editor_font_config",
            "get_ui_font_config", "set_ui_font_config",
            "set_font_size_level", "set_chat_zoom",
            "reset_page_zoom", "reset_pinch_zoom",
            "browse_ui_font_file", "get_code_font_config",
            "set_code_font_config", "browse_code_font_file",
            "get_streaming_enabled", "set_streaming_enabled",
            "get_codex_sandbox_mode", "set_codex_sandbox_mode",
            "get_send_shortcut", "set_send_shortcut",
            "get_auto_open_file_enabled", "get_markdown_review_config",
            "set_markdown_review_config", "set_auto_open_file_enabled",
            "get_selection_floating_toolbar", "set_selection_floating_toolbar",
            "get_load_history_on_startup", "set_load_history_on_startup",
            "get_history_load_timeout", "set_history_load_timeout",
            "get_permission_dialog_timeout", "set_permission_dialog_timeout",
            "get_gemini_idle_reap_minutes", "set_gemini_idle_reap_minutes",
            "get_commit_generation_enabled", "set_commit_generation_enabled",
            "get_session_git_repository_matching_enabled", "set_session_git_repository_matching_enabled",
            "get_status_bar_widget_enabled", "set_status_bar_widget_enabled",
            "get_task_completion_notification_enabled", "set_task_completion_notification_enabled",
            "get_ask_user_question_notification_enabled", "set_ask_user_question_notification_enabled",
            "get_system_notification_only_when_unfocused", "set_system_notification_only_when_unfocused",
            "get_ask_user_question_sound_notification_enabled", "set_ask_user_question_sound_notification_enabled",
            "get_ide_theme", "get_ide_background",
            "set_ide_background", "get_commit_prompt",
            "set_commit_prompt", "get_commit_ai_config",
            "set_commit_ai_config", "get_prompt_enhancer_config",
            "set_prompt_enhancer_config", "get_project_commit_prompt",
            "set_project_commit_prompt", "record_input_history",
            "delete_input_history_item", "clear_input_history",
            "get_sound_notification_config", "set_sound_notification_enabled",
            "set_sound_only_when_unfocused", "set_selected_sound",
            "set_custom_sound_path", "test_sound",
            "browse_sound_file", "set_user_language",
            "clear_user_language"
    );

    private static final Set<String> SPECIAL_ROUTES = Set.of(
            "usage_sync", "usage_stop", "usage_export",
            "get_ide_background", "set_ide_background", "set_user_language", "clear_user_language"
    );

    private final List<String> calls = new ArrayList<>();
    private final CodemossSettingsService settings = new CodemossSettingsService() {
        private String language;
        @Override public String getUserLanguage() { return language; }
        @Override public void setUserLanguage(String value) {
            calls.add("save " + value);
            language = value;
        }
        @Override public void clearUserLanguage() {
            calls.add("clear");
            language = null;
        }
    };
    private final HandlerContext context = new HandlerContext(null, null, null, settings, null) {
        @Override public void syncIdeBackground(Boolean choice) { calls.add("background " + choice); }
        @Override public JsSender captureJavaScriptExecutor() {
            calls.add("capture");
            return calls::add;
        }
        @Override public String escapeJs(String value) { return value; }
        @Override public void callJavaScript(String name, String... args) {
            assertEquals("window.applyIdeaLanguageConfig", name);
            assertEquals(1, args.length);
            var config = JsonParser.parseString(args[0]).getAsJsonObject();
            String source = config.get("source").getAsString();
            calls.add("push " + source + ("user".equals(source) ? " " + config.get("language").getAsString() : ""));
        }
    };
    private SettingsHandler handler;
    private String expectedContent;

    @Before
    public void setUp() throws Exception {
        // Keep the real per-window callback lifecycle without connecting to the IDE message bus.
        Field registered = field(ThemeConfigService.class, "listenerRegistered");
        boolean previous = registered.getBoolean(null);
        try {
            registered.setBoolean(null, true);
            handler = new SettingsHandler(context);
        } finally {
            registered.setBoolean(null, previous);
        }
        installRecorders();
        installProjectRecorder();
    }

    @After
    public void tearDown() {
        if (handler != null) {
            handler.dispose();
        }
        LanguageConfigService.invalidateUserLanguageCache();
    }

    @Test
    public void preservesDeclaredOrderAndTheTwoDispatchOnlyCommands() {
        assertEquals(89, DECLARED.size());
        assertEquals(DECLARED, Arrays.asList(handler.getSupportedTypes()));
        var dispatcher = new MessageDispatcher();
        dispatcher.registerHandler(handler);
        for (String type : List.of("get_ai_title_generation_enabled", "set_ai_title_generation_enabled")) {
            assertFalse(dispatcher.hasHandlerFor(type));
            assertTrue(dispatcher.dispatch(type, null));
            assertEquals(List.of(type), calls);
            calls.clear();
        }
    }

    @Test
    public void eachDelegatedCommandCallsOnlyItsOwnMethodAndForwardsContentUnchanged() {
        var types = new ArrayList<>(DECLARED);
        types.removeAll(SPECIAL_ROUTES);
        types.add("get_ai_title_generation_enabled");
        types.add("set_ai_title_generation_enabled");
        assertEquals(84, types.size());
        for (String type : types) {
            for (String content : new String[] { "  {\"requestId\":\"a:b\"}\n", null }) {
                expectedContent = content;
                assertTrue(type, handler.handle(type, content));
                assertEquals(type, List.of(type), calls);
                calls.clear();
            }
        }
    }

    @Test
    public void rejectsUnknownTypesAndPreservesTheNullTypeException() throws Exception {
        for (String type : List.of("", "unknown", "GET_MODE", "set_mode ", "usage_unknown", "get_mode:suffix")) {
            assertFalse(type, handler.handle(type, "true"));
        }
        assertThrows(NullPointerException.class, () -> handler.handle(null, null));
        assertTrue(calls.isEmpty());
        assertNull(field(SettingsHandler.class, "usageHandler").get(handler));
    }

    @Test
    public void backgroundRequiresAnExactBooleanButAlwaysConsumesTheCommand() {
        assertTrue(handler.handle("get_ide_background", "false"));
        assertTrue(handler.handle("set_ide_background", "true"));
        assertTrue(handler.handle("set_ide_background", "false"));
        for (String value : new String[] { "TRUE", " false", "1", "", null }) {
            assertTrue(handler.handle("set_ide_background", value));
        }
        assertEquals(List.of("background null", "background true", "background false"), calls);
    }

    @Test
    public void languageChangesPersistThenPushTheAuthoritativePreference() {
        assertTrue(handler.handle("set_user_language", "{\"language\":\"ja\"}"));
        assertTrue(handler.handle("set_user_language", "{\"language\":\"\"}"));
        assertTrue(handler.handle("clear_user_language", "ignored"));
        assertEquals(List.of("save ja", "push user ja", "push user ja", "clear", "push idea"), calls);
    }

    @Test
    @SuppressWarnings("unchecked")
    public void usageCommandsShareOneLazyHandlerAndStopOnlyTheRequestedScan() throws Exception {
        Field usage = field(SettingsHandler.class, "usageHandler");
        assertNull(usage.get(handler));
        // An invalid source exits after capturing the page, before any filesystem scan can start.
        assertTrue(handler.handle("usage_sync", "{\"id\":\"scan\",\"source\":{}}"));
        assertEquals(List.of("capture"), calls);
        var instance = (UsageHandler) usage.get(handler);
        var active = (AtomicReference<String>) field(UsageHandler.class, "active").get(instance);
        active.set("scan");
        assertTrue(handler.handle("usage_stop", "{\"id\":\"other\"}"));
        assertEquals("scan", active.get());
        assertTrue(handler.handle("usage_stop", "{\"id\":\"scan\"}"));
        assertNull(active.get());
        assertTrue(handler.handle("usage_export", "{\"id\":\"export\"}"));
        assertSame(instance, usage.get(handler));
        assertEquals(List.of("capture", "capture", "window.onUsageExport?.('export',false);"), calls);
        active.set("pending");
        handler.dispose();
        assertNull(active.get());
    }

    private static Field field(Class<?> owner, String name) throws NoSuchFieldException {
        Field field = owner.getDeclaredField(name);
        field.setAccessible(true);
        return field;
    }

    // The production constructor owns its delegates. Replace them only on this test instance.
    private void replace(String name, Object recorder) throws ReflectiveOperationException {
        field(SettingsHandler.class, name).set(handler, recorder);
    }

    private void received(String type) {
        calls.add(type);
    }

    private void received(String type, String content) {
        assertEquals(type, expectedContent, content);
        received(type);
    }

    private void installRecorders() throws ReflectiveOperationException {
        replace("permissionModeHandler", new PermissionModeHandler(context) {
            @Override public void handleGetMode() { received("get_mode"); }
            @Override public void handleSetMode(String value) { received("set_mode", value); }
        });
        replace("modelProviderHandler", new ModelProviderHandler(context, new UsagePushService(context)) {
            @Override public void handleSetModel(String value) { received("set_model", value); }
            @Override public void handleSetProvider(String value) { received("set_provider", value); }
            @Override public void handleSetReasoningEffort(String value) { received("set_reasoning_effort", value); }
            @Override public void handleSetClaudeUltracode(String value) { received("set_claude_ultracode", value); }
            @Override public void handleSetGeminiSandbox(String value) { received("set_gemini_sandbox", value); }
            @Override public void handleSetCodexFastMode(String value) { received("set_codex_fast_mode", value); }
        });
        replace("dshPresetHandler", new DshPresetHandler(context) {
            @Override public void handleSetDshPreset(String value) { received("set_dsh_preset", value); }
        });
        replace("nodePathHandler", new NodePathHandler(context) {
            @Override public void handleGetNodePath() { received("get_node_path"); }
            @Override public void handleSetNodePath(String value) { received("set_node_path", value); }
        });
        replace("claudeCliPathHandler", new ClaudeCliPathHandler(context) {
            @Override public void handleGetClaudeCliPath() { received("get_claude_cli_path"); }
            @Override public void handleSetClaudeCliPath(String value) { received("set_claude_cli_path", value); }
        });
        replace("claudeConfigDirHandler", new ClaudeConfigDirHandler(context) {
            @Override public void handleGetClaudeConfigDir() { received("get_claude_config_dir"); }
            @Override public void handleSetClaudeConfigDir(String value) { received("set_claude_config_dir", value); }
        });
        replace("codexSubscriptionQuotaHandler", new CodexSubscriptionQuotaHandler(context) {
            @Override public void handleGetCodexSubscriptionQuota(String value) { received("get_codex_subscription_quota", value); }
        });
        replace("inputHistoryHandler", new InputHistoryHandler(context) {
            @Override public void handleRecordInputHistory(String value) { received("record_input_history", value); }
            @Override public void handleDeleteInputHistoryItem(String value) { received("delete_input_history_item", value); }
            @Override public void handleClearInputHistory() { received("clear_input_history"); }
        });
        replace("soundSettingsHandler", new SoundSettingsHandler(context) {
            @Override public void handleGetSoundNotificationConfig() { received("get_sound_notification_config"); }
            @Override public void handleSetSoundNotificationEnabled(String value) { received("set_sound_notification_enabled", value); }
            @Override public void handleSetSoundOnlyWhenUnfocused(String value) { received("set_sound_only_when_unfocused", value); }
            @Override public void handleSetSelectedSound(String value) { received("set_selected_sound", value); }
            @Override public void handleSetCustomSoundPath(String value) { received("set_custom_sound_path", value); }
            @Override public void handleTestSound(String value) { received("test_sound", value); }
            @Override public void handleBrowseSoundFile() { received("browse_sound_file"); }
        });
    }

    private void installProjectRecorder() throws ReflectiveOperationException {
        replace("projectConfigHandler", new ProjectConfigHandler(context) {
            @Override public void handleGetWorkingDirectory() { received("get_working_directory"); }
            @Override public void handleSetWorkingDirectory(String value) { received("set_working_directory", value); }
            @Override public void handleGetEditorFontConfig() { received("get_editor_font_config"); }
            @Override public void handleGetUiFontConfig() { received("get_ui_font_config"); }
            @Override public void handleSetUiFontConfig(String value) { received("set_ui_font_config", value); }
            @Override public void handleSetFontSizeLevel(String value) { received("set_font_size_level", value); }
            @Override public void handleSetChatZoom(String value) { received("set_chat_zoom", value); }
            @Override public void handleResetPageZoom(String value) { received("reset_page_zoom", value); }
            @Override public void handleResetPinchZoom() { received("reset_pinch_zoom"); }
            @Override public void handleBrowseUiFontFile() { received("browse_ui_font_file"); }
            @Override public void handleGetCodeFontConfig() { received("get_code_font_config"); }
            @Override public void handleSetCodeFontConfig(String value) { received("set_code_font_config", value); }
            @Override public void handleBrowseCodeFontFile() { received("browse_code_font_file"); }
            @Override public void handleGetStreamingEnabled() { received("get_streaming_enabled"); }
            @Override public void handleSetStreamingEnabled(String value) { received("set_streaming_enabled", value); }
            @Override public void handleGetCodexSandboxMode() { received("get_codex_sandbox_mode"); }
            @Override public void handleSetCodexSandboxMode(String value) { received("set_codex_sandbox_mode", value); }
            @Override public void handleGetSendShortcut() { received("get_send_shortcut"); }
            @Override public void handleSetSendShortcut(String value) { received("set_send_shortcut", value); }
            @Override public void handleGetAutoOpenFileEnabled() { received("get_auto_open_file_enabled"); }
            @Override public void handleGetMarkdownReviewConfig() { received("get_markdown_review_config"); }
            @Override public void handleSetMarkdownReviewConfig(String value) { received("set_markdown_review_config", value); }
            @Override public void handleSetAutoOpenFileEnabled(String value) { received("set_auto_open_file_enabled", value); }
            @Override public void handleGetSelectionFloatingToolbar() { received("get_selection_floating_toolbar"); }
            @Override public void handleSetSelectionFloatingToolbar(String value) { received("set_selection_floating_toolbar", value); }
            @Override public void handleGetLoadHistoryOnStartup() { received("get_load_history_on_startup"); }
            @Override public void handleSetLoadHistoryOnStartup(String value) { received("set_load_history_on_startup", value); }
            @Override public void handleGetHistoryLoadTimeout() { received("get_history_load_timeout"); }
            @Override public void handleSetHistoryLoadTimeout(String value) { received("set_history_load_timeout", value); }
            @Override public void handleGetPermissionDialogTimeout() { received("get_permission_dialog_timeout"); }
            @Override public void handleSetPermissionDialogTimeout(String value) { received("set_permission_dialog_timeout", value); }
            @Override public void handleGetGeminiIdleReapMinutes() { received("get_gemini_idle_reap_minutes"); }
            @Override public void handleSetGeminiIdleReapMinutes(String value) { received("set_gemini_idle_reap_minutes", value); }
            @Override public void handleGetCommitGenerationEnabled() { received("get_commit_generation_enabled"); }
            @Override public void handleSetCommitGenerationEnabled(String value) { received("set_commit_generation_enabled", value); }
            @Override public void handleGetSessionGitRepositoryMatchingEnabled() { received("get_session_git_repository_matching_enabled"); }
            @Override public void handleSetSessionGitRepositoryMatchingEnabled(String value) { received("set_session_git_repository_matching_enabled", value); }
            @Override public void handleGetStatusBarWidgetEnabled() { received("get_status_bar_widget_enabled"); }
            @Override public void handleSetStatusBarWidgetEnabled(String value) { received("set_status_bar_widget_enabled", value); }
            @Override public void handleGetTaskCompletionNotificationEnabled() { received("get_task_completion_notification_enabled"); }
            @Override public void handleSetTaskCompletionNotificationEnabled(String value) { received("set_task_completion_notification_enabled", value); }
            @Override public void handleGetAskUserQuestionNotificationEnabled() { received("get_ask_user_question_notification_enabled"); }
            @Override public void handleSetAskUserQuestionNotificationEnabled(String value) { received("set_ask_user_question_notification_enabled", value); }
            @Override public void handleGetSystemNotificationOnlyWhenUnfocused() { received("get_system_notification_only_when_unfocused"); }
            @Override public void handleSetSystemNotificationOnlyWhenUnfocused(String value) { received("set_system_notification_only_when_unfocused", value); }
            @Override public void handleGetAskUserQuestionSoundNotificationEnabled() { received("get_ask_user_question_sound_notification_enabled"); }
            @Override public void handleSetAskUserQuestionSoundNotificationEnabled(String value) { received("set_ask_user_question_sound_notification_enabled", value); }
            @Override public void handleGetAiTitleGenerationEnabled() { received("get_ai_title_generation_enabled"); }
            @Override public void handleSetAiTitleGenerationEnabled(String value) { received("set_ai_title_generation_enabled", value); }
            @Override public void handleGetIdeTheme() { received("get_ide_theme"); }
            @Override public void handleGetCommitPrompt() { received("get_commit_prompt"); }
            @Override public void handleSetCommitPrompt(String value) { received("set_commit_prompt", value); }
            @Override public void handleGetCommitAiConfig() { received("get_commit_ai_config"); }
            @Override public void handleSetCommitAiConfig(String value) { received("set_commit_ai_config", value); }
            @Override public void handleGetPromptEnhancerConfig() { received("get_prompt_enhancer_config"); }
            @Override public void handleSetPromptEnhancerConfig(String value) { received("set_prompt_enhancer_config", value); }
            @Override public void handleGetProjectCommitPrompt() { received("get_project_commit_prompt"); }
            @Override public void handleSetProjectCommitPrompt(String value) { received("set_project_commit_prompt", value); }
        });
    }
}
