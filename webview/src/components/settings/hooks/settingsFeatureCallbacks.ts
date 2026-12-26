import type { TFunction } from 'i18next';
import { normalizeAiFeatureConfig, DEFAULT_COMMIT_AI_CONFIG } from '../../../types/aiFeatureConfig';
import { normalizePromptEnhancerConfig } from '../../../types/promptEnhancer';
import type { SettingsWindowCallbacksDeps } from './useSettingsWindowCallbacks';
type GetDeps = () => SettingsWindowCallbacksDeps;

export function bindAiFeatures(d: GetDeps, t: TFunction) {
  // Commit AI prompt callback
  window.updateCommitPrompt = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setCommitPrompt(data.commitPrompt || '');
      d().setSavingCommitPrompt(false);
      if (data.projectCommitPrompt !== undefined) {
        d().setProjectCommitPrompt(data.projectCommitPrompt || '');
      }
      if (data.saved) {
        d().addToast(t('toast.saveSuccess'), 'success');
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse commit prompt:', error);
      d().setSavingCommitPrompt(false);
      d().addToast(t('toast.saveFailed'), 'error');
    }
  };

  window.updatePromptEnhancerConfig = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setPromptEnhancerConfig(normalizePromptEnhancerConfig(data));
    } catch (error) {
      console.error('[SettingsView] Failed to parse prompt enhancer config:', error);
    }
  };

  window.updateCommitAiConfig = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setCommitAiConfig(normalizeAiFeatureConfig(data, DEFAULT_COMMIT_AI_CONFIG));
    } catch (error) {
      console.error('[SettingsView] Failed to parse commit AI config:', error);
    }
  };

  // Project-level commit AI prompt callback
  window.updateProjectCommitPrompt = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setProjectCommitPrompt(data.projectCommitPrompt || '');
      d().setSavingProjectCommitPrompt(false);
      if (data.saved) {
        d().addToast(t('toast.saveSuccess'), 'success');
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse project commit prompt:', error);
      d().setSavingProjectCommitPrompt(false);
      d().addToast(t('toast.saveFailed'), 'error');
    }
  };

  return () => {
    window.updateCommitPrompt = undefined;
    window.updateCommitAiConfig = undefined;
    window.updatePromptEnhancerConfig = undefined;
    window.updateProjectCommitPrompt = undefined;
  };
}

export function bindInterfaceFlags(d: GetDeps) {
  // AI commit generation config callback
  window.updateCommitGenerationEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setCommitGenerationEnabled?.(data.commitGenerationEnabled ?? true);
    } catch (error) {
      console.error('[SettingsView] Failed to parse commit generation config:', error);
    }
  };

  // AI session title generation config callback
  window.updateAiTitleGenerationEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setAiTitleGenerationEnabled?.(data.aiTitleGenerationEnabled ?? true);
    } catch (error) {
      console.error('[SettingsView] Failed to parse AI title generation config:', error);
    }
  };

  window.updateSessionGitRepositoryMatchingEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setSessionGitRepositoryMatchingEnabled?.(data.sessionGitRepositoryMatchingEnabled === true);
    } catch (error) {
      console.error('[SettingsView] Failed to parse session repository matching config:', error);
    }
  };

  // Status bar widget config callback
  window.updateStatusBarWidgetEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setStatusBarWidgetEnabled?.(data.statusBarWidgetEnabled ?? true);
    } catch (error) {
      console.error('[SettingsView] Failed to parse status bar widget config:', error);
    }
  };

  return () => {
    window.updateCommitGenerationEnabled = undefined;
    window.updateAiTitleGenerationEnabled = undefined;
    window.updateSessionGitRepositoryMatchingEnabled = undefined;
    window.updateStatusBarWidgetEnabled = undefined;
  };
}

export function bindNotifications(d: GetDeps) {
  // Task completion notification config callback (opt-in feature, default false)
  window.updateTaskCompletionNotificationEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setTaskCompletionNotificationEnabled?.(data.taskCompletionNotificationEnabled ?? false);
    } catch (error) {
      console.error('[SettingsView] Failed to parse task completion notification config:', error);
    }
  };

  // AskUserQuestion reminder notification config callback (opt-in feature, default false)
  window.updateAskUserQuestionNotificationEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setAskUserQuestionNotificationEnabled?.(data.askUserQuestionNotificationEnabled ?? false);
    } catch (error) {
      console.error('[SettingsView] Failed to parse ask user question notification config:', error);
    }
  };

  // System notification focus gate config callback (default false)
  window.updateSystemNotificationOnlyWhenUnfocused = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setSystemNotificationOnlyWhenUnfocused?.(data.systemNotificationOnlyWhenUnfocused ?? false);
    } catch (error) {
      console.error('[SettingsView] Failed to parse system notification focus config:', error);
    }
  };

  // AskUserQuestion reminder sound notification config callback (opt-in feature, default false)
  window.updateAskUserQuestionSoundNotificationEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setAskUserQuestionSoundNotificationEnabled?.(data.askUserQuestionSoundNotificationEnabled ?? false);
    } catch (error) {
      console.error('[SettingsView] Failed to parse ask user question sound notification config:', error);
    }
  };

  // Sound notification config callback
  window.updateSoundNotificationConfig = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      if (data.enabled !== undefined) {
        d().setSoundNotificationEnabled?.(data.enabled);
      }
      if (data.onlyWhenUnfocused !== undefined) {
        d().setSoundOnlyWhenUnfocused?.(data.onlyWhenUnfocused);
      }
      if (data.selectedSound !== undefined) {
        d().setSelectedSound?.(data.selectedSound);
      }
      if (data.customSoundPath !== undefined) {
        d().setCustomSoundPath?.(data.customSoundPath);
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse sound notification config:', error);
    }
  };

  return () => {
    window.updateTaskCompletionNotificationEnabled = undefined;
    window.updateAskUserQuestionNotificationEnabled = undefined;
    window.updateSystemNotificationOnlyWhenUnfocused = undefined;
    window.updateAskUserQuestionSoundNotificationEnabled = undefined;
  };
}
