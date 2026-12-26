import { expectCodexModel, restoreCodexBinding, setCodexModelSwitchPending } from '../utils/codexModelSwitch';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { sendBridgeEvent } from '../utils/bridge';
import { isTabRecoveryPending } from '../utils/sessionTransitionState';
import {
  apply1MContextSuffix,
  GEMINI_DEFAULT_MODEL_ID,
  isValidDshPreset,
  isValidPermissionMode,
} from '../components/ChatInputBox/types';
import type { PermissionMode } from '../components/ChatInputBox/types';
import { isSpecialProviderId } from '../types/provider';
import { useClaudeProvider } from './providers/useClaudeProvider';
import { useCodexProvider } from './providers/useCodexProvider';
import { useGrokProvider } from './providers/useGrokProvider';
import { useKimiProvider } from './providers/useKimiProvider';
import { useMiniMaxProvider } from './providers/useMiniMaxProvider';
import { useZcodeProvider } from './providers/useZcodeProvider';
import { useOpenCodeProvider } from './providers/useOpenCodeProvider';
import { usePiProvider } from './providers/usePiProvider';
import { useOmpProvider } from './providers/useOmpProvider';
import { isCliOnlyProvider } from './providers/cliProviders';
import { useOmpRoles } from './providers/useCliModels';
import { useDshProvider } from './providers/useDshProvider';
import { useUsageTracking } from './providers/useUsageTracking';
import { useProviderSettings } from './providers/useProviderSettings';
import { useModelStatePersistence } from './providers/useModelStatePersistence';
import {
  applyCliModeSelect,
  applyModelSelect,
  buildThinkingUpdatePayload,
  deriveCodexAccessScopeFromMode,
  effectiveCodexSandboxFromSettings,
  expectedCodexRuntimeSettings,
  resolveProviderModel,
  resolveProviderPermissionMode,
  selectedModelForProvider,
  withAlwaysThinkingEnabled,
  type CodexApprovalPreset,
  type CodexCollaborationMode,
  type CodexSandboxSelection,
  type CodexSandboxSource,
} from './modelProviderStateHelpers';

export type ViewMode = 'chat' | 'history' | 'settings';

export interface UseModelProviderStateOptions {
  addToast: (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void;
  t: TFunction;
}

/**
 * Orchestrates provider/model/permission state. Composes four single-purpose
 * sub-hooks (Claude / Codex / usage tracking / provider settings) plus a
 * persistence hook, then wires the cross-slice state (currentProvider +
 * permissionMode) and the cross-provider handlers (mode/model/provider switch,
 * long-context toggle, always-thinking toggle).
 *
 * The flat return shape is preserved as the public API: callers (App,
 * ChatScreen, AppDialogs, useMessageSender) destructure individual fields.
 *
 * `currentProviderRef` is exposed for window callbacks registered with stable
 * identity that must read the current provider when fired by the JCEF bridge.
 * The ref is mirrored inside useEffect so no ref access happens during render.
 */
export function useModelProviderState({ addToast, t }: UseModelProviderStateOptions) {
  // ── Cross-slice state owned by the orchestrator ──
  const [currentProvider, setCurrentProvider] = useState('claude');
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('default');
  // Commit the recovered provider and permissions before releasing the input and queue.
  const [tabRecoveryApplied, setTabRecoveryApplied] = useState(false);
  const [codexCollaborationMode, setCodexCollaborationMode] = useState<CodexCollaborationMode>('default');
  const [storedCodexPreset, setCodexApprovalPreset] = useState<CodexApprovalPreset>('request');
  const [storedCodexSandbox, setCodexSandboxSelection] = useState<CodexSandboxSelection>('workspace-write');
  const [codexSandboxSource, setCodexSandboxSource] = useState<CodexSandboxSource>('default');
  const [codexEffectiveSettings, setCodexEffectiveSettings] = useState<Record<string, unknown> | null>(null);
  const [codexSettingsPending, setCodexSettingsPending] = useState(false);
  const pendingCodexSettingsRequest = useRef<string | null>(null);
  const submitCodexSettings = useCallback((settings: {
    collaborationMode: CodexCollaborationMode;
    approvalPreset: CodexApprovalPreset;
    sandboxSelection: CodexSandboxSelection;
    sandboxSource: CodexSandboxSource;
    permissionMode: PermissionMode;
  }) => {
    const requestId = crypto.randomUUID();
    pendingCodexSettingsRequest.current = requestId;
    setCodexSettingsPending(true);
    if (sendBridgeEvent('codex_update_settings', JSON.stringify({ requestId, settings })) === false) {
      pendingCodexSettingsRequest.current = null;
      setCodexSettingsPending(false);
      addToast(t('toast.codexSettingsDispatchFailed'), 'error');
    }
  }, [addToast, t]);

  // Gemini model slot: a full catalog slug where family+effort is ONE slug
  // ('auto' = let the CLI pick its own default).
  const [selectedGeminiModel, setSelectedGeminiModel] = useState(GEMINI_DEFAULT_MODEL_ID);

  // Gemini mode slot: the CLI natively supports default/plan/acceptEdits/auto/bypassPermissions.
  // `--sandbox` is orthogonal to the permission mode and lives in its own toggle below.
  const [geminiPermissionMode, setGeminiPermissionMode] = useState<PermissionMode>('default');
  const [geminiSandbox, setGeminiSandbox] = useState(false);
  const handleGeminiSandboxChange = useCallback((enabled: boolean) => {
    if (isTabRecoveryPending()) return;
    setGeminiSandbox(enabled);
    sendBridgeEvent('set_gemini_sandbox', String(enabled));
  }, []);

  // External-facing ref so window callbacks can read the latest provider
  // without re-binding. Mirrored in an effect (bridge callbacks fire async,
  // after commit) so render stays free of ref writes.
  const currentProviderRef = useRef(currentProvider);
  useEffect(() => {
    currentProviderRef.current = currentProvider;
  }, [currentProvider]);

  // A previous provider's confirmation cannot describe a newly selected runtime.
  useEffect(() => {
    setCodexEffectiveSettings(null);
    pendingCodexSettingsRequest.current = null;
    setCodexSettingsPending(false);
  }, [currentProvider]);

  // ── Provider-specific sub-hooks ──
  const claude = useClaudeProvider();
  const codex = useCodexProvider();
  const grok = useGrokProvider();
  const kimi = useKimiProvider();
  const miniMax = useMiniMaxProvider();
  const zcode = useZcodeProvider();
  const openCode = useOpenCodeProvider();
  const pi = usePiProvider();
  const omp = useOmpProvider();
  // Dynamic omp model roles (listModels payload; static smol/slow/plan until
  // loaded) — drive mode⇔model unification for omp.
  const ompRoles = useOmpRoles();
  const dsh = useDshProvider();
  const { isSdkInstalled, isSdkStatusKnown, sdkStatus, ...usage } = useUsageTracking();
  const settings = useProviderSettings({ addToast, t });

  const {
    selectedClaudeModel, setSelectedClaudeModel,
    claudePermissionMode, setClaudePermissionMode,
    longContextEnabled, setLongContextEnabled,
    claudeUltracode, setClaudeUltracode,
    setClaudeSettingsAlwaysThinkingEnabled,
  } = claude;
  const {
    selectedCodexModel, setSelectedCodexModel,
    codexPermissionMode, setCodexPermissionMode,
    reasoningEffort, setReasoningEffort,
    codexFastMode, setCodexFastMode,
  } = codex;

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

  // Native settings acknowledgements only become effective after the app
  // server emits thread/settings/updated. Keep that boundary visible to the
  // UI so a mid-turn selection is presented as “next turn” until confirmed.
  useEffect(() => {
    const handleRuntimeEvent = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (currentProvider !== 'codex' || !detail) return;
      const payload = detail.payload;
      const runtimeState = payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>).state : undefined;
      if (detail.kind === 'runtimeReset' || (detail.kind === 'runtimeStateChanged'
        && typeof runtimeState === 'string'
        && ['starting', 'initializing', 'draining', 'stopped', 'failed'].includes(runtimeState))) {
        setCodexEffectiveSettings(null);
        return;
      }
      if (detail.kind !== 'thread/settings/updated'
        || (detail.rootThreadId && detail.threadId !== detail.rootThreadId)) return;
      setCodexEffectiveSettings(payload && typeof payload === 'object' && !Array.isArray(payload)
        ? payload as Record<string, unknown> : null);
      const settings = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {};
      const collaboration = settings.collaborationMode as { mode?: string } | undefined;
      const sandbox = settings.sandboxPolicy as { type?: string } | string | undefined;
      const sandboxType = typeof sandbox === 'string' ? sandbox : sandbox?.type;
      const expected = expectedCodexRuntimeSettings({
        permissionMode: codexPermissionMode,
        collaborationMode: codexCollaborationMode,
        approvalPreset: codexApprovalPreset,
        sandboxSelection: codexSandboxSelection,
      });
      const matches = collaboration?.mode === expected.collaborationMode
        && settings.approvalPolicy === expected.approvalPolicy
        && settings.approvalsReviewer === expected.approvalsReviewer
        && (sandboxType === expected.sandboxPolicyType || sandboxType === expected.sandbox);
      if (matches) pendingCodexSettingsRequest.current = null;
      setCodexSettingsPending((pending) => pending && !matches);
    };
    window.addEventListener('codex-runtime-event', handleRuntimeEvent);
    return () => window.removeEventListener('codex-runtime-event', handleRuntimeEvent);
  }, [currentProvider, codexPermissionMode, codexApprovalPreset, codexCollaborationMode, codexSandboxSelection]);

  useEffect(() => {
    const handleSettingsResponse = (event: Event) => {
      if (currentProvider !== 'codex') return;
      let detail: unknown = (event as CustomEvent<unknown>).detail;
      if (typeof detail === 'string') {
        try { detail = JSON.parse(detail); } catch { return; }
      }
      if (!detail || typeof detail !== 'object' || Array.isArray(detail)) return;
      const response = detail as Record<string, unknown>;
      if (response.requestType !== 'codex_update_settings' || typeof response.error !== 'string'
        || !pendingCodexSettingsRequest.current || response.requestId !== pendingCodexSettingsRequest.current) return;
      const requested = response.requestedSettings;
      if (!requested || typeof requested !== 'object' || Array.isArray(requested)) return;
      const values = requested as Record<string, unknown>;
      const expected: Record<string, string> = {
        collaborationMode: codexCollaborationMode,
        approvalPreset: codexApprovalPreset,
        sandboxSelection: codexSandboxSelection,
        permissionMode: codexPermissionMode,
      };
      const keys = Object.keys(expected).filter(key => Object.hasOwn(values, key));
      // A late failure from a previous selection must not clear the current selection's pending state.
      if (!keys.length || keys.some(key => values[key] !== expected[key])) return;
      pendingCodexSettingsRequest.current = null;
      setCodexSettingsPending(false);
      const errorKey = response.error === 'Codex runtime access is inactive'
        ? 'toast.codexSettingsRuntimeInactive'
        : response.error === 'Codex app-server daemon is unavailable' || response.error === 'Codex bridge is unavailable'
          ? 'toast.codexSettingsServiceUnavailable'
          : response.error === 'Codex settings update failed' || response.error === 'Codex settings update returned no acknowledgement'
            ? 'toast.codexSettingsUpdateFailed'
            : null;
      addToast(errorKey ? t(errorKey) : response.error, 'error');
    };
    window.addEventListener('codex-interaction-response', handleSettingsResponse);
    return () => window.removeEventListener('codex-interaction-response', handleSettingsResponse);
  }, [currentProvider, codexPermissionMode, codexApprovalPreset, codexCollaborationMode, codexSandboxSelection, addToast, t]);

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
    submitCodexSettings({ collaborationMode: codexCollaborationMode,
      approvalPreset: derived.approvalPreset, sandboxSelection: derived.sandboxSelection,
      sandboxSource: codexSandboxSource, permissionMode: codexPermissionMode });
  }, [currentProvider, tabRecoveryApplied, codexApprovalPreset, codexPermissionMode, codexSandboxSelection, codexSandboxSource, codexCollaborationMode, submitCodexSettings]);

  const {
    selectedGrokModel, setSelectedGrokModel,
    grokPermissionMode, setGrokPermissionMode,
  } = grok;
  const {
    selectedKimiModel, setSelectedKimiModel,
    kimiPermissionMode, setKimiPermissionMode,
  } = kimi;
  const {
    selectedMiniMaxModel, setSelectedMiniMaxModel,
    miniMaxPermissionMode, setMiniMaxPermissionMode,
  } = miniMax;
  const {
    selectedZcodeModel, setSelectedZcodeModel,
    zcodePermissionMode, setZcodePermissionMode,
  } = zcode;
  const {
    selectedOpenCodeModel, setSelectedOpenCodeModel,
    openCodePermissionMode, setOpenCodePermissionMode,
  } = openCode;
  const {
    selectedPiModel, setSelectedPiModel,
    piPermissionMode, setPiPermissionMode,
  } = pi;
  const {
    selectedOmpModel, setSelectedOmpModel,
    ompPermissionMode, setOmpPermissionMode,
  } = omp;
  const {
    selectedDshModel, setSelectedDshModel,
    dshPermissionMode, setDshPermissionMode,
    dshPreset, setDshPreset,
  } = dsh;

  // ── Persistence: load on mount + save on change ──
  useModelStatePersistence({
    setCurrentProvider,
    setSelectedClaudeModel,
    setSelectedCodexModel,
    setClaudePermissionMode,
    setCodexPermissionMode,
    setSelectedGrokModel,
    setSelectedKimiModel,
    setSelectedMiniMaxModel,
    setSelectedZcodeModel,
    setSelectedOpenCodeModel,
    setSelectedPiModel,
    setSelectedOmpModel,
    setSelectedDshModel,
    setSelectedGeminiModel,
    setGrokPermissionMode,
    setKimiPermissionMode,
    setMiniMaxPermissionMode,
    setZcodePermissionMode,
    setOpenCodePermissionMode,
    setPiPermissionMode,
    setOmpPermissionMode,
    setDshPermissionMode,
    setGeminiPermissionMode,
    setPermissionMode,
    setLongContextEnabled,
    setReasoningEffort,
    setClaudeUltracode,
    setGeminiSandbox,
    setCodexFastMode,
    setDshPreset,
    setCodexCollaborationMode,
    setCodexApprovalPreset,
    setCodexSandboxSelection,
    setCodexSandboxSource,
    currentProvider,
    selectedClaudeModel,
    selectedCodexModel,
    claudePermissionMode,
    codexPermissionMode,
    selectedGrokModel,
    selectedKimiModel,
    selectedMiniMaxModel,
    selectedZcodeModel,
    selectedOpenCodeModel,
    selectedPiModel,
    selectedOmpModel,
    selectedDshModel,
    selectedGeminiModel,
    grokPermissionMode,
    kimiPermissionMode,
    miniMaxPermissionMode,
    zcodePermissionMode,
    openCodePermissionMode,
    piPermissionMode,
    ompPermissionMode,
    dshPermissionMode,
    geminiPermissionMode,
    longContextEnabled,
    reasoningEffort,
    claudeUltracode,
    geminiSandbox,
    codexFastMode,
    dshPreset,
    codexCollaborationMode,
    codexApprovalPreset,
    codexSandboxSelection,
    codexSandboxSource,
  });

  // ── Computed values ──
  const selectedModel = selectedModelForProvider(currentProvider, {
    claude: selectedClaudeModel,
    codex: selectedCodexModel,
    grok: selectedGrokModel,
    kimi: selectedKimiModel,
    minimax: selectedMiniMaxModel,
    zcode: selectedZcodeModel,
    opencode: selectedOpenCodeModel,
    pi: selectedPiModel,
    omp: selectedOmpModel,
    dsh: selectedDshModel,
    gemini: selectedGeminiModel,
  });
  const currentSdkInstalled = useMemo(
    () => isSdkInstalled(currentProvider),
    [isSdkInstalled, currentProvider],
  );
  const currentSdkStatusError = useMemo(
    () => usage.sdkStatusError !== null && !isSdkStatusKnown(currentProvider)
      ? usage.sdkStatusError
      : null,
    [currentProvider, isSdkStatusKnown, usage.sdkStatusError],
  );
  // Whether the installed Claude SDK meets the minimum version required for
  // the selected feature tier. `undefined` means the backend has not reported it;
  // callers must only act on an explicit `false` to avoid false positives.
  // Codex no longer gates features on a TypeScript SDK version: its runtime is
  // the CLI itself and capability decisions come from the native runtime.
  const claudeSdkMeetsMinimum = sdkStatus?.['claude-sdk']?.meetsMinimumVersion;
  const handleModeSelect = useCallback((mode: PermissionMode) => {
    if (isTabRecoveryPending()) return;
    const normalizedMode: PermissionMode = mode === 'sandbox' && currentProvider !== 'gemini'
      ? 'default'
      : mode;
    if (currentProvider === 'codex') {
      // Codex exposes plan as a native collaboration mode while approval
      // policy remains an independent setting carried by the next turn.
      setPermissionMode(normalizedMode);
      setCodexPermissionMode(normalizedMode);
      const collaborationMode: CodexCollaborationMode = normalizedMode === 'plan' ? 'plan' : 'default';
      setCodexCollaborationMode(collaborationMode);
      const approvalPreset: CodexApprovalPreset = normalizedMode === 'plan'
          || (normalizedMode === 'default' && codexCollaborationMode === 'plan') ? codexApprovalPreset : normalizedMode === 'auto'
        ? 'auto'
        : normalizedMode === 'bypassPermissions' ? 'full-access' : 'request';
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
      return;
    }
    if (isCliOnlyProvider(currentProvider)) {
      applyCliModeSelect(currentProvider, normalizedMode, {
        setPermissionMode,
        setGrokPermissionMode,
        setKimiPermissionMode,
        setMiniMaxPermissionMode,
        setZcodePermissionMode,
        setOpenCodePermissionMode,
        setPiPermissionMode,
        setOmpPermissionMode,
        setDshPermissionMode,
        setGeminiPermissionMode,
        setSelectedOmpModel,
      });
      return;
    }
    setPermissionMode(normalizedMode);
    setClaudePermissionMode(normalizedMode);
    sendBridgeEvent('set_mode', normalizedMode);
  }, [
    currentProvider,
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
    setClaudePermissionMode,
    setGrokPermissionMode,
    setKimiPermissionMode,
    setMiniMaxPermissionMode,
    setZcodePermissionMode,
    setOpenCodePermissionMode,
    setPiPermissionMode,
    setOmpPermissionMode,
    setSelectedOmpModel,
    setDshPermissionMode,
    setGeminiPermissionMode,
  ]);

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

  const handleModelSelect = useCallback((modelId: string) => {
    if (isTabRecoveryPending()) return;
    if (currentProvider === 'gemini') {
      setSelectedGeminiModel(modelId);
      sendBridgeEvent('set_model', modelId);
      return;
    }
    if (currentProvider === 'codex') expectCodexModel(modelId);
    applyModelSelect(currentProvider, modelId, longContextEnabled, ompRoles, {
      setSelectedClaudeModel,
      setSelectedCodexModel,
      setSelectedGrokModel,
      setSelectedKimiModel,
      setSelectedMiniMaxModel,
      setSelectedZcodeModel,
      setSelectedOpenCodeModel,
      setSelectedPiModel,
      setSelectedOmpModel,
      setSelectedDshModel,
      setOmpPermissionMode,
      setPermissionMode,
    });
  }, [
    currentProvider,
    longContextEnabled,
    ompRoles,
    setSelectedClaudeModel,
    setSelectedCodexModel,
    setSelectedGrokModel,
    setSelectedKimiModel,
    setSelectedMiniMaxModel,
    setSelectedZcodeModel,
    setSelectedOpenCodeModel,
    setSelectedPiModel,
    setSelectedOmpModel,
    setOmpPermissionMode,
    setSelectedDshModel,
    setSelectedGeminiModel,
  ]);

  const handleProviderSelect = useCallback((providerId: string, fromHistory = false) => {
    if (isTabRecoveryPending()) return;
    pendingCodexSettingsRequest.current = null;
    setCurrentProvider(providerId);
    sendBridgeEvent('set_provider', providerId);

    const modeToSet = resolveProviderPermissionMode(providerId, {
      claude: claudePermissionMode,
      codex: codexPermissionMode,
      grok: grokPermissionMode,
      kimi: kimiPermissionMode,
      minimax: miniMaxPermissionMode,
      zcode: zcodePermissionMode,
      opencode: openCodePermissionMode,
      pi: piPermissionMode,
      omp: ompPermissionMode,
      dsh: dshPermissionMode,
      gemini: geminiPermissionMode,
    });
    setPermissionMode(modeToSet);
    // Dynamic omp roles are not in Java's static mode whitelist — the
    // set_model event below carries the role; skip set_mode for them.
    if (providerId !== 'omp' || isValidPermissionMode(modeToSet)) {
      sendBridgeEvent('set_mode', modeToSet);
    }

    const newModel = resolveProviderModel(providerId, {
      claude: selectedClaudeModel,
      codex: selectedCodexModel,
      grok: selectedGrokModel,
      kimi: selectedKimiModel,
      minimax: selectedMiniMaxModel,
      zcode: selectedZcodeModel,
      opencode: selectedOpenCodeModel,
      pi: selectedPiModel,
      omp: selectedOmpModel,
      dsh: selectedDshModel,
      gemini: selectedGeminiModel,
    }, longContextEnabled);
    // History applies its own model immediately after switching providers.
    if (providerId === 'codex' && (fromHistory || restoreCodexBinding(newModel, 'provider-switch'))) return;
    setCodexModelSwitchPending(false);
    if (providerId === 'codex') expectCodexModel(newModel);
    sendBridgeEvent('set_model', newModel);
    if (providerId === 'gemini') {
      sendBridgeEvent('set_gemini_sandbox', String(geminiSandbox));
    }
  }, [
    claudePermissionMode,
    codexPermissionMode,
    grokPermissionMode,
    kimiPermissionMode,
    miniMaxPermissionMode,
    zcodePermissionMode,
    openCodePermissionMode,
    piPermissionMode,
    ompPermissionMode,
    dshPermissionMode,
    geminiPermissionMode,
    geminiSandbox,
    selectedCodexModel,
    selectedClaudeModel,
    selectedGrokModel,
    selectedKimiModel,
    selectedMiniMaxModel,
    selectedZcodeModel,
    selectedOpenCodeModel,
    selectedPiModel,
    selectedOmpModel,
    selectedDshModel,
    selectedGeminiModel,
    longContextEnabled,
  ]);

  const handleLongContextChange = useCallback((enabled: boolean) => {
    if (isTabRecoveryPending()) return;
    setLongContextEnabled(enabled);
    if (currentProvider === 'claude') {
      sendBridgeEvent('set_model', apply1MContextSuffix(selectedClaudeModel, enabled));
    }
  }, [currentProvider, selectedClaudeModel, setLongContextEnabled]);

  const handleDshPresetChange = useCallback((preset: string) => {
    if (!isValidDshPreset(preset)) return;
    setDshPreset(preset);
    if (currentProvider === 'dsh') {
      sendBridgeEvent('set_dsh_preset', preset);
    }
  }, [currentProvider, setDshPreset]);

  const handleToggleThinking = useCallback((enabled: boolean) => {
    const config = settings.activeProviderConfig;
    const isSpecialProvider = isSpecialProviderId(config?.id || '');

    setClaudeSettingsAlwaysThinkingEnabled(enabled);

    if (!config || isSpecialProvider) {
      settings.setActiveProviderConfig(prev => withAlwaysThinkingEnabled(prev, enabled));
      sendBridgeEvent('set_thinking_enabled', JSON.stringify({ enabled }));
      addToast(enabled ? t('toast.thinkingEnabled') : t('toast.thinkingDisabled'), 'success');
      return;
    }

    settings.setActiveProviderConfig(prev => withAlwaysThinkingEnabled(prev, enabled));

    sendBridgeEvent('update_provider', buildThinkingUpdatePayload(config, enabled));
    addToast(enabled ? t('toast.thinkingEnabled') : t('toast.thinkingDisabled'), 'success');
  }, [settings, setClaudeSettingsAlwaysThinkingEnabled, addToast, t]);

  return {
    ...claude,
    ...codex,
    ...grok,
    ...kimi,
    ...miniMax,
    ...zcode,
    ...openCode,
    ...pi,
    ...omp,
    ...dsh,
    ...usage,
    ...settings,
    sdkStatus,
    sdkStatusError: currentSdkStatusError,
    currentProvider, setCurrentProvider,
    tabRecoveryApplied, setTabRecoveryApplied,
    cliStateSetters: {
      grok: { setSelectedModel: setSelectedGrokModel, setPermissionMode: setGrokPermissionMode },
      kimi: { setSelectedModel: setSelectedKimiModel, setPermissionMode: setKimiPermissionMode },
      minimax: { setSelectedModel: setSelectedMiniMaxModel, setPermissionMode: setMiniMaxPermissionMode },
      zcode: { setSelectedModel: setSelectedZcodeModel, setPermissionMode: setZcodePermissionMode },
      opencode: { setSelectedModel: setSelectedOpenCodeModel, setPermissionMode: setOpenCodePermissionMode },
      pi: { setSelectedModel: setSelectedPiModel, setPermissionMode: setPiPermissionMode },
      omp: { setSelectedModel: setSelectedOmpModel, setPermissionMode: setOmpPermissionMode },
      dsh: { setSelectedModel: setSelectedDshModel, setPermissionMode: setDshPermissionMode },
    },
    selectedGeminiModel, setSelectedGeminiModel, setGeminiPermissionMode,
    geminiSandbox, setGeminiSandbox, handleGeminiSandboxChange,
    permissionMode, setPermissionMode,
    codexCollaborationMode, setCodexCollaborationMode,
    codexApprovalPreset, setCodexApprovalPreset,
    codexSandboxSelection, setCodexSandboxSelection,
    codexSandboxSource, setCodexSandboxSource,
    codexEffectiveSettings,
    codexEffectiveSandbox: effectiveCodexSandboxFromSettings(codexEffectiveSettings),
    codexSettingsPending,
    selectedModel,
    currentSdkInstalled,
    claudeSdkMeetsMinimum,
    // The Codex runtime is the CLI itself; native auto capability is decided
    // by native constraints at send time, not by a TypeScript SDK version.
    codexNativeAutoReviewAvailable: true,
    currentProviderRef,
    handleModeSelect,
    handleCodexSandboxSelectionChange,
    handleModelSelect,
    handleProviderSelect,
    handleDshPresetChange,
    handleLongContextChange,
    handleToggleThinking,
  };
}
