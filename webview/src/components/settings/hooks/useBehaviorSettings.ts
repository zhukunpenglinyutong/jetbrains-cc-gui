import { useState, useCallback } from 'react';
import type { UseSettingsBasicActionsProps, CodexSandboxModeOption } from './useSettingsBasicActions';
import {
  DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS,
  clampPermissionDialogTimeoutSeconds,
} from '../../../utils/permissionDialogTimeout';
import {
  DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS,
  clampHistoryLoadTimeoutSeconds,
} from '../../../utils/historyLoadTimeout';
import { codexRequiresManualFileReview } from '../../../hooks/modelProviderStateHelpers';
import { sendToJava } from './settingsMessage';

function useCodexSandbox(props: UseSettingsBasicActionsProps) {
  const {
    codexPermissionModeProp,
    codexSandboxSelectionProp,
    codexSandboxSourceProp,
    codexSandboxEffectiveProp,
    onCodexSandboxSelectionChangeProp,
  } = props;

  // The chat selection takes precedence over the legacy Java record.
  const [codexSandboxMode, setCodexSandboxMode] = useState<CodexSandboxModeOption>('workspace-write');
  const [codexSandboxSource, setCodexSandboxSource] = useState('default');
  const hasChatSandbox = codexSandboxSelectionProp !== undefined;
  const effectiveCodexSandboxMode = hasChatSandbox ? codexSandboxSelectionProp : codexSandboxMode;
  const effectiveCodexSandboxSource = hasChatSandbox ? (codexSandboxSourceProp ?? 'default') : codexSandboxSource;
  const codexSuggestModeEnforced = codexRequiresManualFileReview(codexPermissionModeProp);
  const codexSandboxDesired: CodexSandboxModeOption = codexSuggestModeEnforced ? 'read-only' : effectiveCodexSandboxMode;
  // Only the runtime can confirm the effective policy.
  const codexSandboxEffective = hasChatSandbox ? (codexSandboxEffectiveProp ?? null) : null;

  const handleCodexSandboxModeChange = useCallback((mode: CodexSandboxModeOption) => {
    setCodexSandboxMode(mode);
    setCodexSandboxSource('user');
    // The chat state is what every turn sends; without this the next message
    // would overwrite the new scope with the stale one.
    onCodexSandboxSelectionChangeProp?.(mode);
    const payload = { sandboxMode: mode };
    sendToJava(`set_codex_sandbox_mode:${JSON.stringify(payload)}`);
    // New Codex handlers receive provenance and validate the independent
    // access range; the legacy message above remains for older hosts.
    sendToJava(`set_codex_sandbox_selection:${JSON.stringify({ selection: mode, source: 'user' })}`);
  }, [onCodexSandboxSelectionChangeProp]);

  return {
    state: {
      codexSandboxMode: effectiveCodexSandboxMode,
      setCodexSandboxMode,
      codexSandboxSource: effectiveCodexSandboxSource,
      setCodexSandboxSource,
      codexSandboxDesired,
      codexSandboxEffective,
      codexSuggestModeEnforced,
      codexSandboxConflict: false,
    },
    handleCodexSandboxModeChange,
  };
}

function useHistoryStartup() {
  const [loadHistoryOnStartup, setLoadHistoryOnStartup] = useState<boolean>(true);
  const [historyLoadTimeoutSeconds, setHistoryLoadTimeoutSeconds] = useState(
    DEFAULT_HISTORY_LOAD_TIMEOUT_SECONDS,
  );

  const handleLoadHistoryOnStartupChange = useCallback((enabled: boolean) => {
    setLoadHistoryOnStartup(enabled);
    sendToJava(`set_load_history_on_startup:${JSON.stringify({ loadHistoryOnStartup: enabled })}`);
  }, []);

  const handleHistoryLoadTimeoutChange = useCallback((seconds: number) => {
    const bounded = clampHistoryLoadTimeoutSeconds(seconds);
    setHistoryLoadTimeoutSeconds(bounded);
    sendToJava(`set_history_load_timeout:${JSON.stringify({ historyLoadTimeoutSeconds: bounded })}`);
  }, []);

  return {
    state: {
      loadHistoryOnStartup,
      setLoadHistoryOnStartup,
      historyLoadTimeoutSeconds,
      setHistoryLoadTimeoutSeconds,
    },
    actions: {
      handleLoadHistoryOnStartupChange,
      handleHistoryLoadTimeoutChange,
    },
  };
}

function usePermissionDialog({
  permissionDialogTimeoutSecondsProp,
  onPermissionDialogTimeoutChangeProp,
}: UseSettingsBasicActionsProps) {
  // App.tsx owns the timeout, so there is no local copy.
  const permissionDialogTimeoutSeconds =
    permissionDialogTimeoutSecondsProp ?? DEFAULT_PERMISSION_DIALOG_TIMEOUT_SECONDS;

  const handlePermissionDialogTimeoutChange = useCallback((seconds: number) => {
    const clamped = clampPermissionDialogTimeoutSeconds(seconds);
    onPermissionDialogTimeoutChangeProp?.(clamped);
    const payload = { permissionDialogTimeoutSeconds: clamped };
    sendToJava(`set_permission_dialog_timeout:${JSON.stringify(payload)}`);
  }, [onPermissionDialogTimeoutChangeProp]);

  return { permissionDialogTimeoutSeconds, handlePermissionDialogTimeoutChange };
}

export function useBehaviorSettings(props: UseSettingsBasicActionsProps) {
  const {
    streamingEnabledProp,
    onStreamingEnabledChangeProp,
    sendShortcutProp,
    onSendShortcutChangeProp,
    autoOpenFileEnabledProp,
    onAutoOpenFileEnabledChangeProp,
  } = props;

  const [localStreamingEnabled, setLocalStreamingEnabled] = useState<boolean>(false);
  const streamingEnabled = streamingEnabledProp ?? localStreamingEnabled;
  const sandbox = useCodexSandbox(props);
  const [localSendShortcut, setLocalSendShortcut] = useState<'enter' | 'cmdEnter'>('enter');
  const sendShortcut = sendShortcutProp ?? localSendShortcut;
  const [localAutoOpenFileEnabled, setLocalAutoOpenFileEnabled] = useState<boolean>(false);
  const autoOpenFileEnabled = autoOpenFileEnabledProp ?? localAutoOpenFileEnabled;
  const history = useHistoryStartup();
  const permissionDialog = usePermissionDialog(props);

  // Let App.tsx persist controlled settings. Standalone panels write to Java directly.
  const handleStreamingEnabledChange = useCallback((enabled: boolean) => {
    if (onStreamingEnabledChangeProp) {
      onStreamingEnabledChangeProp(enabled);
    } else {
      setLocalStreamingEnabled(enabled);
      const payload = { streamingEnabled: enabled };
      sendToJava(`set_streaming_enabled:${JSON.stringify(payload)}`);
    }
  }, [onStreamingEnabledChangeProp]);

  const handleSendShortcutChange = useCallback((shortcut: 'enter' | 'cmdEnter') => {
    if (onSendShortcutChangeProp) {
      onSendShortcutChangeProp(shortcut);
    } else {
      setLocalSendShortcut(shortcut);
      const payload = { sendShortcut: shortcut };
      sendToJava(`set_send_shortcut:${JSON.stringify(payload)}`);
    }
  }, [onSendShortcutChangeProp]);

  const handleAutoOpenFileEnabledChange = useCallback((enabled: boolean) => {
    if (onAutoOpenFileEnabledChangeProp) {
      onAutoOpenFileEnabledChangeProp(enabled);
    } else {
      setLocalAutoOpenFileEnabled(enabled);
      const payload = { autoOpenFileEnabled: enabled };
      sendToJava(`set_auto_open_file_enabled:${JSON.stringify(payload)}`);
    }
  }, [onAutoOpenFileEnabledChangeProp]);

  return {
    state: {
      localStreamingEnabled,
      setLocalStreamingEnabled,
      streamingEnabled,
      ...sandbox.state,
      localSendShortcut,
      setLocalSendShortcut,
      sendShortcut,
      localAutoOpenFileEnabled,
      setLocalAutoOpenFileEnabled,
      autoOpenFileEnabled,
      ...history.state,
    },
    actions: {
      handleStreamingEnabledChange,
      handleCodexSandboxModeChange: sandbox.handleCodexSandboxModeChange,
      handleSendShortcutChange,
      handleAutoOpenFileEnabledChange,
      ...history.actions,
    },
    permissionDialog,
  };
}
