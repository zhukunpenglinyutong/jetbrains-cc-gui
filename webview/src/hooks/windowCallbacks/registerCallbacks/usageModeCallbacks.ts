/**
 * usageModeCallbacks.ts
 *
 * Registers window bridge callbacks for usage statistics, permission modes, and
 * model/provider updates: onUsageUpdate, onModeChanged, onModeReceived,
 * onModelChanged, onModelConfirmed, updateActiveProvider, updateThinkingEnabled,
 * updateStreamingEnabled, updateSendShortcut, updateAutoOpenFileEnabled.
 */

import type { UseWindowCallbacksOptions } from '../../useWindowCallbacks';
import type { CodexFastMode, PermissionMode, ReasoningEffort } from '../../../components/ChatInputBox/types';
import {
  has1MContextSuffix,
  isValidPermissionMode,
  normalizeClaudeModelId,
  strip1MContextSuffix,
} from '../../../components/ChatInputBox/types';
import { drainPendingSettings, startInitialSettingsRequest } from '../settingsBootstrap';
import { clampPermissionDialogTimeoutSeconds } from '../../../utils/permissionDialogTimeout';
import { readCustomClaudeModelIds } from '../../../utils/customClaudeModels';
import { normalizeCliPermissionMode } from '../../providers/cliProviders';

export function registerUsageModeCallbacks(options: UseWindowCallbacksOptions): void {
  const {
    setUsagePercentage,
    setUsageUsedTokens,
    setUsageMaxTokens,
    setPermissionMode,
    setCurrentProvider,
    setClaudePermissionMode,
    setCodexPermissionMode,
    setSelectedClaudeModel,
    setSelectedCodexModel,
    setSelectedGeminiModel,
    setGeminiPermissionMode,
    setSelectedDevinModel,
    setDevinPermissionMode,
    setLongContextEnabled,
    setReasoningEffort,
    setClaudeUltracode,
    setGeminiSandbox,
    setCodexFastMode,
    setProviderConfigVersion,
    setActiveProviderConfig,
    setClaudeSettingsAlwaysThinkingEnabled,
    setStreamingEnabledSetting,
    setSendShortcut,
    setAutoOpenFileEnabled,
    setPermissionDialogTimeoutSeconds,
    currentProviderRef,
    syncActiveProviderModelMapping,
  } = options;

  window.onUsageUpdate = (json) => {
    try {
      const data = JSON.parse(json);
      if (typeof data.percentage === 'number') {
        const used =
          typeof data.usedTokens === 'number'
            ? data.usedTokens
            : typeof data.totalTokens === 'number'
              ? data.totalTokens
              : undefined;
        const max =
          typeof data.maxTokens === 'number'
            ? data.maxTokens
            : typeof data.limit === 'number'
              ? data.limit
              : undefined;

        if (used !== undefined && max !== undefined && used > max * 2) {
          console.warn(
            '[Frontend] Usage data may be incorrect: used=' + used + ', max=' + max,
          );
        }

        const safePercentage = Math.max(0, Math.min(100, data.percentage));
        setUsagePercentage(safePercentage);
        setUsageUsedTokens(used);
        setUsageMaxTokens(max);
      }
    } catch (error) {
      console.error('[Frontend] Failed to parse usage update:', error);
    }
  };

  if (typeof window.__pendingUsageUpdate === 'string') {
    const pending = window.__pendingUsageUpdate;
    delete window.__pendingUsageUpdate;
    window.onUsageUpdate(pending);
  }

  const updateMode = (mode?: PermissionMode, providerOverride?: string) => {
    const activeProvider = providerOverride || currentProviderRef.current;
    // Migrate the legacy Java/CLI alias before validating the callback payload.
    const canonicalMode = mode === 'autoEdit' ? 'acceptEdits' : mode;
    const modeForProvider = activeProvider === 'omp' ? mode : canonicalMode;
    const normalizedMode = activeProvider === 'claude' || activeProvider === 'codex'
      ? canonicalMode
      : normalizeCliPermissionMode(modeForProvider ?? 'default', activeProvider);
    if (isValidPermissionMode(normalizedMode)) {
      const nextMode: PermissionMode = normalizedMode;
      setPermissionMode((prev) => (prev === nextMode ? prev : nextMode));
      if (activeProvider === 'codex') {
        setCodexPermissionMode((prev) => (prev === nextMode ? prev : nextMode));
      } else if (activeProvider === 'gemini') {
        // Gemini's plan/sandbox would otherwise leak into the Claude slot.
        setGeminiPermissionMode?.((prev) => (prev === nextMode ? prev : nextMode));
      } else if (activeProvider === 'devin') {
        setDevinPermissionMode?.(nextMode);
      } else {
        setClaudePermissionMode((prev) => (prev === nextMode ? prev : nextMode));
      }
    }
  };

  window.onModeChanged = (mode) => updateMode(mode as PermissionMode);
  window.onModeReceived = (mode) => updateMode(mode as PermissionMode);

  window.onModelChanged = (modelId) => {
    const provider = currentProviderRef.current;
    if (provider === 'claude') {
      setSelectedClaudeModel(normalizeClaudeModelId(modelId, readCustomClaudeModelIds()));
    } else if (provider === 'codex') {
      setSelectedCodexModel(modelId);
    }
  };

  window.onModelConfirmed = (modelId, provider) => {
    if (provider === 'claude') {
      setSelectedClaudeModel(normalizeClaudeModelId(modelId, readCustomClaudeModelIds()));
    } else if (provider === 'codex') {
      setSelectedCodexModel(modelId);
    } else if (provider === 'gemini') {
      // Java fires onModelConfirmed for EVERY provider (ModelProviderHandler),
      // so a gemini confirmation previously fell through every branch and the
      // gemini model slot never heard about it. Gemini ids are full catalog
      // slugs (family+effort in ONE slug) — stored raw, like codex.
      setSelectedGeminiModel?.(modelId);
    } else if (provider === 'devin') {
      setSelectedDevinModel?.(modelId);
    }
  };

  window.applyBackendTabState = (json: string) => {
    try {
      const state = JSON.parse(json) as Record<string, unknown>;
      const provider = state.provider;
      if (provider !== 'claude' && provider !== 'codex' && provider !== 'gemini' && provider !== 'devin') {
        throw new Error('invalid provider');
      }

      if (provider !== 'devin' && typeof state.geminiSandbox === 'boolean') {
        // Recovery may arrive before the restore effect runs. Replace the stale HTML value too.
        window.__INITIAL_TAB_GEMINI_SANDBOX__ = state.geminiSandbox;
        setGeminiSandbox?.(state.geminiSandbox);
      } else if (provider === 'gemini') {
        // When Java omits geminiSandbox (null in SessionState), clear any stale provisional value.
        window.__INITIAL_TAB_GEMINI_SANDBOX__ = false;
        setGeminiSandbox?.(false);
      }

      // This is Java -> UI recovery state, not a user selection. Update the
      // synchronous ref and React state without emitting set_provider/set_model.
      currentProviderRef.current = provider;
      setCurrentProvider(provider);

      if (typeof state.model === 'string' && state.model.length > 0) {
        if (provider === 'claude') {
          setSelectedClaudeModel(normalizeClaudeModelId(strip1MContextSuffix(state.model), readCustomClaudeModelIds()));
          setLongContextEnabled(has1MContextSuffix(state.model));
        } else if (provider === 'codex') {
          setSelectedCodexModel(state.model);
        } else if (provider === 'devin') {
          setSelectedDevinModel?.(state.model);
        } else {
          setSelectedGeminiModel?.(state.model);
        }
      }

      updateMode(state.permissionMode as PermissionMode | undefined, provider);
      if (provider === 'gemini') {
        // Gemini's snapshot only owns its provider, model, mode, and sandbox.
        window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
        return;
      }

      const reasoningValues: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
      if (reasoningValues.includes(state.reasoningEffort as ReasoningEffort)) {
        setReasoningEffort(state.reasoningEffort as ReasoningEffort);
      }
      if (provider === 'devin') {
        window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
        return;
      }
      if (typeof state.claudeUltracode === 'boolean') {
        setClaudeUltracode?.(state.claudeUltracode);
      }
      if (state.codexFastMode === 'normal' || state.codexFastMode === 'fast') {
        setCodexFastMode(state.codexFastMode as CodexFastMode);
      }
      window.__CCGUI_RECOVERY_STATE_APPLIED__ = true;
    } catch (error) {
      console.error('[Frontend] Failed to apply backend tab state:', error);
    }
  };

  if (typeof window.__pendingBackendTabState === 'string') {
    const pending = window.__pendingBackendTabState;
    delete window.__pendingBackendTabState;
    window.applyBackendTabState(pending);
  }

  const providerEventDispatcher = window.updateActiveProvider;
  window.updateActiveProvider = (jsonStr: string) => {
    try {
      const provider = JSON.parse(jsonStr);
      syncActiveProviderModelMapping(provider);
      setProviderConfigVersion((prev) => prev + 1);
      setActiveProviderConfig(provider);
    } catch (error) {
      console.error('[Frontend] Failed to parse active provider in App:', error);
    }
    // Forward to the runtime-provider dispatcher installed at bootstrap so
    // subscribeActiveProvider listeners (RuntimeProviderSelect,
    // useClaudePlanUsage, …) keep receiving updates — replacing it here would
    // silence the whole subscriber registry.
    if (providerEventDispatcher) {
      try {
        providerEventDispatcher(jsonStr);
      } catch (error) {
        console.error('[Frontend] Active provider dispatcher failed:', error);
      }
    }
  };

  window.updateThinkingEnabled = (jsonStr: string) => {
    const trimmed = (jsonStr || '').trim();
    try {
      const data = JSON.parse(trimmed);
      if (typeof data === 'boolean') {
        setClaudeSettingsAlwaysThinkingEnabled(data);
        return;
      }
      if (data && typeof data.enabled === 'boolean') {
        setClaudeSettingsAlwaysThinkingEnabled(data.enabled);
        return;
      }
    } catch {
      if (trimmed === 'true' || trimmed === 'false') {
        setClaudeSettingsAlwaysThinkingEnabled(trimmed === 'true');
      }
    }
  };

  window.updateStreamingEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      setStreamingEnabledSetting(data.streamingEnabled ?? true);
    } catch (error) {
      console.error('[Frontend] Failed to parse streaming enabled:', error);
    }
  };

  window.updateSendShortcut = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      if (data.sendShortcut === 'enter' || data.sendShortcut === 'cmdEnter') {
        setSendShortcut(data.sendShortcut);
      }
    } catch (error) {
      console.error('[Frontend] Failed to parse send shortcut:', error);
    }
  };

  window.updateAutoOpenFileEnabled = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      setAutoOpenFileEnabled(data.autoOpenFileEnabled ?? false);
    } catch (error) {
      console.error('[Frontend] Failed to parse auto open file enabled:', error);
    }
  };

  window.updatePermissionDialogTimeout = (jsonStr: string) => {
    try {
      const data = JSON.parse(jsonStr);
      setPermissionDialogTimeoutSeconds(clampPermissionDialogTimeoutSeconds(data.permissionDialogTimeoutSeconds));
    } catch (error) {
      const errorName = error instanceof Error ? error.name : 'UnknownError';
      console.error(`[Frontend] Failed to parse permission dialog timeout payload: ${errorName}`);
    }
  };

  // Drain any pending settings that arrived before callback registration
  drainPendingSettings();
  // Kick off initial settings requests
  startInitialSettingsRequest();
}
