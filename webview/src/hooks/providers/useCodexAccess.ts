import { useCallback, useEffect, useLayoutEffect, useState } from 'react';
import type { PermissionMode } from '../../components/ChatInputBox/types';
import { sendBridgeEvent } from '../../utils/bridge';
import { isTabRecoveryPending } from '../../utils/sessionTransitionState';
import {
  deriveCodexAccessScopeFromMode,
  type CodexApprovalPreset,
  type CodexCollaborationMode,
  type CodexSandboxSelection,
  type CodexSandboxSource,
} from '../modelProviderStateHelpers';
import type { UseCodexProviderReturn } from './useCodexProvider';
import { useCodexSettingsEvents, type CodexSettingsDispatch } from './useCodexSettingsSync';
import type { UseProviderSettingsOptions } from './useProviderSettings';

function useCodexScope(currentProvider: string, tabRecoveryApplied: boolean, codexPermissionMode: PermissionMode) {
  const [codexCollaborationMode, setCodexCollaborationMode] = useState<CodexCollaborationMode>('default');
  const [storedCodexPreset, setCodexApprovalPreset] = useState<CodexApprovalPreset>('request');
  const [storedCodexSandbox, setCodexSandboxSelection] = useState<CodexSandboxSelection>('workspace-write');
  const [codexSandboxSource, setCodexSandboxSource] = useState<CodexSandboxSource>('default');

  // The shared snapshot may have inherited Full Auto from another tab. Resolve
  // it during render so even the first queued turn sees the recovered scope.
  // Plan owns its approval policy independently. Keep explicitly narrower scopes.
  const recoveredCodex = tabRecoveryApplied && currentProvider === 'codex';
  const recoveredAuto = recoveredCodex && codexPermissionMode === 'auto';
  const recoveredManual = recoveredCodex && (codexPermissionMode === 'acceptEdits' || codexPermissionMode === 'default');
  const resetDerivedAccess = recoveredManual && (codexSandboxSource === 'default'
    || (codexSandboxSource === 'user' && storedCodexPreset === 'full-access'));
  const codexApprovalPreset = recoveredAuto ? 'auto' : recoveredManual ? 'request' : storedCodexPreset;
  const codexSandboxSelection = (recoveredAuto || resetDerivedAccess) && storedCodexSandbox === 'danger-full-access'
    ? 'workspace-write' : storedCodexSandbox;
  useLayoutEffect(() => {
    if (!tabRecoveryApplied) return;
    // Retire the provisional values so switching into Plan cannot revive them.
    if (storedCodexPreset !== codexApprovalPreset) setCodexApprovalPreset(codexApprovalPreset);
    if (storedCodexSandbox !== codexSandboxSelection) setCodexSandboxSelection(codexSandboxSelection);
    window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
  }, [tabRecoveryApplied, storedCodexPreset, storedCodexSandbox, codexApprovalPreset, codexSandboxSelection]);

  return {
    codexCollaborationMode, setCodexCollaborationMode,
    codexApprovalPreset, setCodexApprovalPreset,
    codexSandboxSelection, setCodexSandboxSelection,
    codexSandboxSource, setCodexSandboxSource,
  };
}

function approvalForMode(
  mode: PermissionMode,
  collaboration: CodexCollaborationMode,
  approval: CodexApprovalPreset,
): CodexApprovalPreset {
  if (mode === 'plan' || (mode === 'default' && collaboration === 'plan')) return approval;
  if (mode === 'auto') return 'auto';
  if (mode === 'bypassPermissions') return 'full-access';
  return 'request';
}

function useCodexModeSelect(
  {
    codexCollaborationMode, setCodexCollaborationMode,
    codexApprovalPreset, setCodexApprovalPreset,
    codexSandboxSelection, setCodexSandboxSelection,
    codexSandboxSource, setCodexSandboxSource,
  }: ReturnType<typeof useCodexScope>,
  setCodexPermissionMode: UseCodexProviderReturn['setCodexPermissionMode'],
  submitCodexSettings: CodexSettingsDispatch['submitCodexSettings'],
) {
  return useCallback((normalizedMode: PermissionMode) => {
    // Codex exposes plan as a native collaboration mode while approval
    // policy remains an independent setting carried by the next turn.
    setCodexPermissionMode(normalizedMode);
    const collaborationMode: CodexCollaborationMode = normalizedMode === 'plan' ? 'plan' : 'default';
    setCodexCollaborationMode(collaborationMode);
    const approvalPreset = approvalForMode(normalizedMode, codexCollaborationMode, codexApprovalPreset);
    setCodexApprovalPreset(approvalPreset);
    let sandboxSelection = codexSandboxSelection;
    let sandboxSource = codexSandboxSource;
    if (normalizedMode === 'bypassPermissions') {
      setCodexSandboxSelection('danger-full-access');
      setCodexSandboxSource('user');
      sandboxSelection = 'danger-full-access';
      sandboxSource = 'user';
    } else if (codexSandboxSelection === 'danger-full-access' && codexSandboxSource !== 'native') {
      // Auto review rejects a full-access sandbox, and default/plan no longer
      // carry bypass semantics — leaving the bypass-installed full-access in
      // place would silently run without a sandbox while the mode selector
      // shows a safer mode. Restore the workspace default; a user who truly
      // wants full access can re-select it in Settings afterwards. A 'native'
      // selection comes from the user's own Codex config and stays untouched.
      setCodexSandboxSelection('workspace-write');
      setCodexSandboxSource('user');
      sandboxSelection = 'workspace-write';
      sandboxSource = 'user';
    }
    submitCodexSettings({
      collaborationMode,
      approvalPreset,
      sandboxSelection,
      sandboxSource,
      permissionMode: normalizedMode,
    });
    sendBridgeEvent('set_mode', normalizedMode);
  }, [
    codexCollaborationMode,
    codexApprovalPreset,
    codexSandboxSelection,
    codexSandboxSource,
    submitCodexSettings,
    setCodexPermissionMode,
    setCodexCollaborationMode,
    setCodexApprovalPreset,
    setCodexSandboxSelection,
    setCodexSandboxSource,
  ]);
}

export function useCodexAccess(
  currentProvider: string,
  tabRecoveryApplied: boolean,
  { codexPermissionMode, setCodexPermissionMode }: UseCodexProviderReturn,
  dispatch: CodexSettingsDispatch,
  { addToast, t }: UseProviderSettingsOptions,
) {
  const access = useCodexScope(currentProvider, tabRecoveryApplied, codexPermissionMode);
  const {
    codexCollaborationMode,
    codexApprovalPreset, setCodexApprovalPreset,
    codexSandboxSelection, setCodexSandboxSelection,
    codexSandboxSource, setCodexSandboxSource,
  } = access;
  const { submitCodexSettings } = dispatch;

  useCodexSettingsEvents(currentProvider, {
    permissionMode: codexPermissionMode,
    collaborationMode: codexCollaborationMode,
    approvalPreset: codexApprovalPreset,
    sandboxSelection: codexSandboxSelection,
  }, dispatch, { addToast, t });

  // The permission mode is app-level state that survives a plugin reinstall,
  // while the access scope lives in webview localStorage, which does not. When
  // the scope was never claimed explicitly (`source === 'default'`, i.e. a wiped
  // or pre-scope snapshot) it must track the authoritative mode instead of
  // sitting on the safe default: otherwise the selector reads Full Auto while
  // the app-server still runs workspace-write and denies writes outside the
  // project. An explicit 'user'/'native'/'migrated' choice is never overridden.
  useEffect(() => {
    if (isTabRecoveryPending(tabRecoveryApplied)) return;
    if (currentProvider !== 'codex' || codexSandboxSource !== 'default') {
      return;
    }
    const derived = deriveCodexAccessScopeFromMode(codexPermissionMode);
    if (!derived) {
      return;
    }
    if (derived.approvalPreset === codexApprovalPreset
      && derived.sandboxSelection === codexSandboxSelection) {
      return;
    }
    setCodexApprovalPreset(derived.approvalPreset);
    setCodexSandboxSelection(derived.sandboxSelection);
    submitCodexSettings({
      collaborationMode: codexCollaborationMode,
      approvalPreset: derived.approvalPreset,
      sandboxSelection: derived.sandboxSelection,
      sandboxSource: codexSandboxSource,
      permissionMode: codexPermissionMode,
    });
  }, [
    currentProvider, tabRecoveryApplied, codexApprovalPreset, codexPermissionMode,
    codexSandboxSelection, codexSandboxSource, codexCollaborationMode, submitCodexSettings,
    setCodexApprovalPreset, setCodexSandboxSelection,
  ]);

  const selectCodexMode = useCodexModeSelect(access, setCodexPermissionMode, submitCodexSettings);

  /**
   * Settings → Permissions sandbox change. The chat state is the value every
   * turn sends, so it must be written here too; marking the scope 'user' stops
   * the boot reconciliation from re-deriving it from the permission mode.
   */
  const handleCodexSandboxSelectionChange = useCallback((mode: CodexSandboxSelection) => {
    if (isTabRecoveryPending()) return;
    if (codexPermissionMode === 'auto' && mode === 'danger-full-access') {
      addToast(t('chat.codexSandboxConflict'), 'warning');
      return;
    }
    setCodexSandboxSelection(mode);
    setCodexSandboxSource('user');
    submitCodexSettings({
      collaborationMode: codexCollaborationMode,
      approvalPreset: codexApprovalPreset,
      sandboxSelection: mode,
      sandboxSource: 'user',
      permissionMode: codexPermissionMode,
    });
  }, [codexCollaborationMode, codexApprovalPreset, codexPermissionMode, submitCodexSettings,
    setCodexSandboxSelection, setCodexSandboxSource, addToast, t]);

  return { access, selectCodexMode, handleCodexSandboxSelectionChange };
}
