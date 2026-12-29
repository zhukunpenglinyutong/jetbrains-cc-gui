import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { sendBridgeEvent } from '../utils/bridge';
import { isTabRecoveryPending } from '../utils/sessionTransitionState';
import {
  apply1MContextSuffix,
  GEMINI_DEFAULT_MODEL_ID,
  isValidDshPreset,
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
import { useOmpRoles } from './providers/useCliModels';
import { useDshProvider } from './providers/useDshProvider';
import { useUsageTracking } from './providers/useUsageTracking';
import { useProviderSettings } from './providers/useProviderSettings';
import { useModelStatePersistence } from './providers/useModelStatePersistence';
import {
  buildThinkingUpdatePayload,
  effectiveCodexSandboxFromSettings,
  withAlwaysThinkingEnabled,
} from './modelProviderStateHelpers';
import { useCodexSettingsDispatch } from './providers/useCodexSettingsSync';
import { useCodexAccess } from './providers/useCodexAccess';
import { useModeSelect, useModelSelect, useProviderSwitch } from './providers/useProviderSelection';

export type ViewMode = 'chat' | 'history' | 'settings';

export interface UseModelProviderStateOptions {
  addToast: (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void;
  t: TFunction;
}

/**
 * Orchestrates provider/model/permission state. Composes the provider
 * slices, Codex access and acknowledgements, usage tracking, provider
 * settings and persistence, then wires the cross-slice state (currentProvider +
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

  const dispatch = useCodexSettingsDispatch(currentProvider, { addToast, t });
  const { codexEffectiveSettings, codexSettingsPending } = dispatch;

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

  const { access, selectCodexMode, handleCodexSandboxSelectionChange } = useCodexAccess(
    currentProvider, tabRecoveryApplied, codex, dispatch, { addToast, t },
  );

  const providers = {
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
  };
  const slots = {
    ...providers,
    ...access,
    currentProvider, setCurrentProvider,
    setPermissionMode,
    selectedGeminiModel, setSelectedGeminiModel,
    geminiPermissionMode, setGeminiPermissionMode,
    geminiSandbox, setGeminiSandbox,
  };

  // ── Persistence: load on mount + save on change ──
  useModelStatePersistence(slots);

  const handleModeSelect = useModeSelect(slots, selectCodexMode);
  const handleModelSelect = useModelSelect(slots, ompRoles);
  const { selectedModel, handleProviderSelect } = useProviderSwitch(slots, dispatch.invalidateCodexRequest);

  // ── Computed values ──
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

  const { selectedClaudeModel, setLongContextEnabled, setClaudeSettingsAlwaysThinkingEnabled } = claude;
  const { setDshPreset } = dsh;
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
    ...providers,
    ...usage,
    ...settings,
    sdkStatus,
    sdkStatusError: currentSdkStatusError,
    currentProvider, setCurrentProvider,
    tabRecoveryApplied, setTabRecoveryApplied,
    cliStateSetters: {
      grok: { setSelectedModel: grok.setSelectedGrokModel, setPermissionMode: grok.setGrokPermissionMode },
      kimi: { setSelectedModel: kimi.setSelectedKimiModel, setPermissionMode: kimi.setKimiPermissionMode },
      minimax: { setSelectedModel: miniMax.setSelectedMiniMaxModel, setPermissionMode: miniMax.setMiniMaxPermissionMode },
      zcode: { setSelectedModel: zcode.setSelectedZcodeModel, setPermissionMode: zcode.setZcodePermissionMode },
      opencode: { setSelectedModel: openCode.setSelectedOpenCodeModel, setPermissionMode: openCode.setOpenCodePermissionMode },
      pi: { setSelectedModel: pi.setSelectedPiModel, setPermissionMode: pi.setPiPermissionMode },
      omp: { setSelectedModel: omp.setSelectedOmpModel, setPermissionMode: omp.setOmpPermissionMode },
      dsh: { setSelectedModel: dsh.setSelectedDshModel, setPermissionMode: dsh.setDshPermissionMode },
    },
    selectedGeminiModel, setSelectedGeminiModel, setGeminiPermissionMode,
    geminiSandbox, setGeminiSandbox, handleGeminiSandboxChange,
    permissionMode, setPermissionMode,
    ...access,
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
