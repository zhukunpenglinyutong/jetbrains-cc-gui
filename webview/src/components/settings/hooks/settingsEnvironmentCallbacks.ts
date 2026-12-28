import type { TFunction } from 'i18next';
import { clampHistoryLoadTimeoutSeconds } from '../../../utils/historyLoadTimeout';
import type { SettingsWindowCallbacksDeps } from './useSettingsWindowCallbacks';
type GetDeps = () => SettingsWindowCallbacksDeps;

export function bindEnvironment(d: GetDeps, t: TFunction) {
  window.showError = (message: string) => {
    d().showAlert('error', t('toast.operationFailed'), message);
    d().setLoading(false);
    d().setSavingNodePath(false);
    d().setSavingClaudeCliPath(false);
    d().setSavingClaudeConfigDir(false);
    d().setSavingWorkingDirectory(false);
    d().setSavingCommitPrompt(false);
    d().setSavingProjectCommitPrompt(false);
  };

  window.showSwitchSuccess = (message: string) => {
    d().showAlert('success', t('toast.switchSuccess'), message);
  };

  window.updateNodePath = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setNodePath(data.path || '');
      d().setNodeVersion(data.version || null);
      if (data.minVersion) {
        d().setMinNodeVersion(data.minVersion);
      }
    } catch (e) {
      console.warn('[SettingsView] Failed to parse updateNodePath JSON, fallback to legacy format:', e);
      d().setNodePath(jsonStr || '');
    }
    d().setSavingNodePath(false);
    window.dispatchEvent(new CustomEvent('nodePathReady'));
  };

  window.updateClaudeCliPath = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setClaudeCliPath(data.path || '');
    } catch (e) {
      console.warn('[SettingsView] Failed to parse updateClaudeCliPath JSON, fallback to legacy format:', e);
      d().setClaudeCliPath(jsonStr || '');
    }
    d().setSavingClaudeCliPath(false);
  };

  window.updateClaudeConfigDir = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setClaudeConfigDir(data.path || '');
    } catch (e) {
      console.warn('[SettingsView] Failed to parse updateClaudeConfigDir JSON:', e);
    }
    d().setSavingClaudeConfigDir(false);
  };

  const onWorkingDirectory = (event: Event) => {
    const directory = (event as CustomEvent<string>).detail;
    if (typeof directory === 'string') d().setWorkingDirectory(directory);
    d().setSavingWorkingDirectory(false);
  };
  window.addEventListener('working-directory-updated', onWorkingDirectory);

  window.showSuccess = (message: string) => {
    d().showAlert('success', t('toast.operationSuccess'), message);
    d().setSavingNodePath(false);
    d().setSavingClaudeCliPath(false);
    d().setSavingClaudeConfigDir(false);
    d().setSavingWorkingDirectory(false);
  };

  window.showSuccessI18n = (i18nKey: string) => {
    const message = t(i18nKey);
    d().addToast(message, 'success');
  };

  return () => {
    window.showError = undefined;
    window.showSwitchSuccess = undefined;
    window.updateNodePath = undefined;
    window.updateClaudeCliPath = undefined;
    window.updateClaudeConfigDir = undefined;
    window.removeEventListener('working-directory-updated', onWorkingDirectory);
    window.showSuccess = undefined;
    window.showSuccessI18n = undefined;
  };
}

export function bindFontsAndTheme(d: GetDeps) {
  window.onEditorFontConfigReceived = (jsonStr: string) => {
    try {
      const config = JSON.parse(jsonStr);
      d().setEditorFontConfig(config);
    } catch (error) {
      console.error('[SettingsView] Failed to parse editor font config:', error);
    }
  };

  window.onUiFontConfigReceived = (jsonStr: string) => {
    try {
      const config = JSON.parse(jsonStr);
      d().setUiFontConfig(config);
      window.applyUiFontConfig?.(config);
    } catch {
      // Silently ignore malformed UI font config from backend
    }
  };

  window.onCodeFontConfigReceived = (jsonStr: string) => {
    try {
      const config = JSON.parse(jsonStr);
      d().setCodeFontConfig(config);
      window.applyCodeFontConfig?.(config);
    } catch {
      // Silently ignore malformed code font config from backend
    }
  };

  // IDE theme callback
  const previousOnIdeThemeReceived = window.onIdeThemeReceived;
  window.onIdeThemeReceived = (jsonStr: string) => {
    try {
      const themeData = JSON.parse(jsonStr);
      const theme = themeData.isDark ? 'dark' : 'light';
      d().setIdeTheme(theme);
      previousOnIdeThemeReceived?.(jsonStr);
    } catch (error) {
      console.error('[SettingsView] Failed to parse IDE theme:', error);
    }
  };

  return () => {
    window.onEditorFontConfigReceived = undefined;
    window.onUiFontConfigReceived = undefined;
    window.onCodeFontConfigReceived = undefined;
    window.onIdeThemeReceived = previousOnIdeThemeReceived;
  };
}

export function bindInteraction(d: GetDeps) {
  // Streaming configuration callback
  const previousUpdateStreamingEnabled = window.updateStreamingEnabled;
  if (!d().onStreamingEnabledChangeProp) {
    window.updateStreamingEnabled = (jsonStr: string) => {
      try {
        const data = JSON.parse(jsonStr);
        d().setLocalStreamingEnabled(data.streamingEnabled ?? true);
      } catch (error) {
        console.error('[SettingsView] Failed to parse streaming config:', error);
      }
    };
  }

  const previousUpdateLoadHistoryOnStartup = window.updateLoadHistoryOnStartup;
  window.updateLoadHistoryOnStartup = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      d().setLoadHistoryOnStartup?.(data.loadHistoryOnStartup ?? true);
    } catch (error) {
      console.error('[SettingsView] Failed to parse load history on startup config:', error);
    }
  };

  const previousUpdateHistoryLoadTimeout = window.updateHistoryLoadTimeout;
  window.updateHistoryLoadTimeout = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      if (typeof data.historyLoadTimeoutSeconds === 'number') {
        d().setHistoryLoadTimeoutSeconds?.(clampHistoryLoadTimeoutSeconds(data.historyLoadTimeoutSeconds));
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse history load timeout:', error);
    }
  };

  // Codex sandbox callback: the legacy project record only. Desired/effective
  // are never reported by the host — the live scope comes from the chat state
  // and the app-server's own thread/settings/updated echo.
  window.updateCodexSandboxMode = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      const mode = data?.sandboxMode;
      if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') {
        d().setCodexSandboxMode?.(mode);
      }
      if (typeof data?.sandboxSource === 'string') {
        d().setCodexSandboxSource?.(data.sandboxSource);
      }
    } catch (error) {
      console.error('[SettingsView] Failed to parse Codex sandbox mode config:', error);
    }
  };

  // Send shortcut configuration callback
  const previousUpdateSendShortcut = window.updateSendShortcut;
  if (!d().onSendShortcutChangeProp) {
    window.updateSendShortcut = (jsonStr: string) => {
      try {
        const data = JSON.parse(jsonStr);
        d().setLocalSendShortcut(data.sendShortcut ?? 'enter');
      } catch (error) {
        console.error('[SettingsView] Failed to parse send shortcut config:', error);
      }
    };
  }

  return () => {
    if (!d().onStreamingEnabledChangeProp) {
      window.updateStreamingEnabled = previousUpdateStreamingEnabled;
    }
    window.updateLoadHistoryOnStartup = previousUpdateLoadHistoryOnStartup;
    window.updateHistoryLoadTimeout = previousUpdateHistoryLoadTimeout;
    window.updateCodexSandboxMode = undefined;
    if (!d().onSendShortcutChangeProp) {
      window.updateSendShortcut = previousUpdateSendShortcut;
    }
  };
}
