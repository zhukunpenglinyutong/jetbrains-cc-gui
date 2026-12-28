package com.github.claudecodegui.handler;

final class ProjectSettingsRoutes {
    private ProjectSettingsRoutes() {}

    static boolean handle(ProjectConfigHandler handler, String type, String content) {
        return workspaceAndDisplay(handler, type, content)
                || interactionAndHistory(handler, type, content)
                || timeoutsAndNotifications(handler, type, content)
                || generationAndGit(handler, type, content);
    }

    private static boolean workspaceAndDisplay(ProjectConfigHandler projectConfigHandler, String type, String content) {
        switch (type) {
            case "get_working_directory":
                projectConfigHandler.handleGetWorkingDirectory();
                return true;
            case "set_working_directory":
                projectConfigHandler.handleSetWorkingDirectory(content);
                return true;
            case "get_editor_font_config":
                projectConfigHandler.handleGetEditorFontConfig();
                return true;
            case "get_ui_font_config":
                projectConfigHandler.handleGetUiFontConfig();
                return true;
            case "set_ui_font_config":
                projectConfigHandler.handleSetUiFontConfig(content);
                return true;
            case "set_font_size_level":
                projectConfigHandler.handleSetFontSizeLevel(content);
                return true;
            case "set_chat_zoom":
                projectConfigHandler.handleSetChatZoom(content);
                return true;
            case "reset_page_zoom":
                projectConfigHandler.handleResetPageZoom(content);
                return true;
            case "reset_pinch_zoom":
                projectConfigHandler.handleResetPinchZoom();
                return true;
            case "browse_ui_font_file":
                projectConfigHandler.handleBrowseUiFontFile();
                return true;
            case "get_code_font_config":
                projectConfigHandler.handleGetCodeFontConfig();
                return true;
            case "set_code_font_config":
                projectConfigHandler.handleSetCodeFontConfig(content);
                return true;
            case "browse_code_font_file":
                projectConfigHandler.handleBrowseCodeFontFile();
                return true;
            default:
                return false;
        }
    }

    private static boolean interactionAndHistory(ProjectConfigHandler projectConfigHandler, String type, String content) {
        switch (type) {
            case "get_streaming_enabled":
                projectConfigHandler.handleGetStreamingEnabled();
                return true;
            case "set_streaming_enabled":
                projectConfigHandler.handleSetStreamingEnabled(content);
                return true;
            case "get_codex_sandbox_mode":
                projectConfigHandler.handleGetCodexSandboxMode();
                return true;
            case "set_codex_sandbox_mode":
                projectConfigHandler.handleSetCodexSandboxMode(content);
                return true;
            case "get_send_shortcut":
                projectConfigHandler.handleGetSendShortcut();
                return true;
            case "set_send_shortcut":
                projectConfigHandler.handleSetSendShortcut(content);
                return true;
            case "get_auto_open_file_enabled":
                projectConfigHandler.handleGetAutoOpenFileEnabled();
                return true;
            case "get_markdown_review_config":
                projectConfigHandler.handleGetMarkdownReviewConfig();
                return true;
            case "set_markdown_review_config":
                projectConfigHandler.handleSetMarkdownReviewConfig(content);
                return true;
            case "set_auto_open_file_enabled":
                projectConfigHandler.handleSetAutoOpenFileEnabled(content);
                return true;
            case "get_selection_floating_toolbar":
                projectConfigHandler.handleGetSelectionFloatingToolbar();
                return true;
            case "set_selection_floating_toolbar":
                projectConfigHandler.handleSetSelectionFloatingToolbar(content);
                return true;
            case "get_load_history_on_startup":
                projectConfigHandler.handleGetLoadHistoryOnStartup();
                return true;
            case "set_load_history_on_startup":
                projectConfigHandler.handleSetLoadHistoryOnStartup(content);
                return true;
            case "get_history_load_timeout":
                projectConfigHandler.handleGetHistoryLoadTimeout();
                return true;
            case "set_history_load_timeout":
                projectConfigHandler.handleSetHistoryLoadTimeout(content);
                return true;
            default:
                return false;
        }
    }

    private static boolean timeoutsAndNotifications(ProjectConfigHandler projectConfigHandler, String type, String content) {
        switch (type) {
            case "get_permission_dialog_timeout":
                projectConfigHandler.handleGetPermissionDialogTimeout();
                return true;
            case "set_permission_dialog_timeout":
                projectConfigHandler.handleSetPermissionDialogTimeout(content);
                return true;
            case "get_gemini_idle_reap_minutes":
                projectConfigHandler.handleGetGeminiIdleReapMinutes();
                return true;
            case "set_gemini_idle_reap_minutes":
                projectConfigHandler.handleSetGeminiIdleReapMinutes(content);
                return true;
            case "get_status_bar_widget_enabled":
                projectConfigHandler.handleGetStatusBarWidgetEnabled();
                return true;
            case "set_status_bar_widget_enabled":
                projectConfigHandler.handleSetStatusBarWidgetEnabled(content);
                return true;
            case "get_task_completion_notification_enabled":
                projectConfigHandler.handleGetTaskCompletionNotificationEnabled();
                return true;
            case "set_task_completion_notification_enabled":
                projectConfigHandler.handleSetTaskCompletionNotificationEnabled(content);
                return true;
            case "get_ask_user_question_notification_enabled":
                projectConfigHandler.handleGetAskUserQuestionNotificationEnabled();
                return true;
            case "set_ask_user_question_notification_enabled":
                projectConfigHandler.handleSetAskUserQuestionNotificationEnabled(content);
                return true;
            case "get_system_notification_only_when_unfocused":
                projectConfigHandler.handleGetSystemNotificationOnlyWhenUnfocused();
                return true;
            case "set_system_notification_only_when_unfocused":
                projectConfigHandler.handleSetSystemNotificationOnlyWhenUnfocused(content);
                return true;
            case "get_ask_user_question_sound_notification_enabled":
                projectConfigHandler.handleGetAskUserQuestionSoundNotificationEnabled();
                return true;
            case "set_ask_user_question_sound_notification_enabled":
                projectConfigHandler.handleSetAskUserQuestionSoundNotificationEnabled(content);
                return true;
            default:
                return false;
        }
    }

    private static boolean generationAndGit(ProjectConfigHandler projectConfigHandler, String type, String content) {
        switch (type) {
            case "get_commit_generation_enabled":
                projectConfigHandler.handleGetCommitGenerationEnabled();
                return true;
            case "set_commit_generation_enabled":
                projectConfigHandler.handleSetCommitGenerationEnabled(content);
                return true;
            case "get_session_git_repository_matching_enabled":
                projectConfigHandler.handleGetSessionGitRepositoryMatchingEnabled();
                return true;
            case "set_session_git_repository_matching_enabled":
                projectConfigHandler.handleSetSessionGitRepositoryMatchingEnabled(content);
                return true;
            case "get_ai_title_generation_enabled":
                projectConfigHandler.handleGetAiTitleGenerationEnabled();
                return true;
            case "set_ai_title_generation_enabled":
                projectConfigHandler.handleSetAiTitleGenerationEnabled(content);
                return true;
            case "get_commit_prompt":
                projectConfigHandler.handleGetCommitPrompt();
                return true;
            case "set_commit_prompt":
                projectConfigHandler.handleSetCommitPrompt(content);
                return true;
            case "get_commit_ai_config":
                projectConfigHandler.handleGetCommitAiConfig();
                return true;
            case "set_commit_ai_config":
                projectConfigHandler.handleSetCommitAiConfig(content);
                return true;
            case "get_prompt_enhancer_config":
                projectConfigHandler.handleGetPromptEnhancerConfig();
                return true;
            case "set_prompt_enhancer_config":
                projectConfigHandler.handleSetPromptEnhancerConfig(content);
                return true;
            case "get_project_commit_prompt":
                projectConfigHandler.handleGetProjectCommitPrompt();
                return true;
            case "set_project_commit_prompt":
                projectConfigHandler.handleSetProjectCommitPrompt(content);
                return true;
            default:
                return false;
        }
    }
}
