import { useCallback, useMemo, useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import type { ButtonAreaProps, CodexFastMode, ModelInfo, OmpApprovalMode, PermissionMode, ReasoningEffort } from './types';
import { DEFAULT_CLAUDE_MODEL_ID, strip1MContextSuffix } from './types';
import { ConfigSelect, ModeSelect, ModelConfigSelect, ProviderSelect } from './selectors';
import { STORAGE_KEYS, validateCodexCustomModels } from '../../types/provider';
import { readClaudeModelMapping } from '../../utils/claudeModelMapping';
import { normalizeSessionClaudeModelId, readCustomClaudeModels } from '../../utils/customClaudeModels';
import { useCliModels, useOmpRoles } from '../../hooks/providers/useCliModels';
import { useToolbarSelectorCompact } from './hooks/useToolbarSelectorCompact';
import { resolveProviderModels } from './resolveProviderModels';
import { resolveVanishedGeminiSelection } from './geminiCatalog';
import { useModelConfigToggles } from '../../contexts/ModelConfigTogglesContext';
import { getCodexModelRestore, isCodexModelSwitchPending, queueCodexModelRestore, setCodexModelSwitchPending } from '../../utils/codexModelSwitch';
import { useSessionSupplier } from '../../contexts/SessionSupplierContext';

/**
 * Get custom Codex model list from localStorage
 * Uses runtime type validation for data safety
 */
function getCustomCodexModels(): ModelInfo[] {
  if (typeof window === 'undefined' || !window.localStorage) {
    return [];
  }
  try {
    const stored = window.localStorage.getItem(STORAGE_KEYS.CODEX_CUSTOM_MODELS);
    if (!stored) {
      return [];
    }
    const parsed = JSON.parse(stored);
    // Use runtime type validation
    const validModels = validateCodexCustomModels(parsed);
    return validModels.map(m => ({
      id: m.id,
      label: m.label || m.id,
      description: m.description,
      supplierId: m.supplierId,
    }));
  } catch {
    return [];
  }
}

/**
 * ButtonArea - Bottom toolbar component
 * Contains mode selector, model selector, attachment button, prompt enhancer button, send/stop button
 */
export const ButtonArea = ({
  disabled = false,
  hasInputContent = false,
  isLoading = false,
  backgroundStopLabel,
  isEnhancing = false,
  selectedModel = DEFAULT_CLAUDE_MODEL_ID,
  permissionMode = 'default',
  currentProvider = 'claude',
  codexNativeAutoReviewAvailable = true,
  reasoningEffort = 'high',
  dshPreset = '',
  claudeUltracode = false,
  onClaudeUltracodeChange,
  ompApprovalMode = 'default',
  codexFastMode = 'normal',
  onSubmit,
  onStop,
  onModeSelect,
  onModelSelect,
  onProviderSelect,
  onReasoningChange,
  onCodexFastModeChange,
  onDshPresetChange,
  onOmpApprovalModeChange,
  onEnhancePrompt,
  alwaysThinkingEnabled = false,
  onToggleThinking,
  streamingEnabled = true,
  onStreamingEnabledChange,
  selectedAgent,
  onAgentSelect,
  onOpenAgentSettings,
  onAddModel,
  onOpenCliSettings,
  longContextEnabled = true,
  onLongContextChange,
  addToast,
}: ButtonAreaProps) => {
  const { t } = useTranslation();
  const sessionSupplier = useSessionSupplier();
  const codexSupplier = currentProvider === 'codex' && sessionSupplier?.provider === 'codex' ? sessionSupplier : null;
  // const fileInputRef = useRef<HTMLInputElement>(null);
  const { cliModels, cliModelsLoading, cliModelsError, cliDefaultModel, cliCatalogHasEntries, cliModelsReplaceBuiltIns,
    cliModelsLoaded, cliReasoningCapabilitiesUnconfirmed, refreshCliModels } = useCliModels(currentProvider, 'session');
  // Dynamic omp roles (static smol/slow/plan fallback until loaded).
  const ompRoles = useOmpRoles();

  // Track changes to custom models in localStorage
  // When localStorage changes, updating this version number triggers useMemo recalculation
  const [customModelsVersion, setCustomModelsVersion] = useState(0);

  // Listen for localStorage changes (cross-tab sync + same-tab custom events)
  useEffect(() => {
    const handleStorageChange = (e: StorageEvent) => {
      if (e.key === STORAGE_KEYS.CODEX_CUSTOM_MODELS || e.key === STORAGE_KEYS.CLAUDE_MODEL_MAPPING || e.key === STORAGE_KEYS.CLAUDE_CUSTOM_MODELS) {
        setCustomModelsVersion(v => v + 1);
      }
    };

    // Listen for custom events (localStorage changes within the same tab)
    const handleCustomStorageChange = (e: CustomEvent<{ key: string }>) => {
      if (e.detail.key === STORAGE_KEYS.CODEX_CUSTOM_MODELS || e.detail.key === STORAGE_KEYS.CLAUDE_MODEL_MAPPING || e.detail.key === STORAGE_KEYS.CLAUDE_CUSTOM_MODELS) {
        setCustomModelsVersion(v => v + 1);
      }
    };

    window.addEventListener('storage', handleStorageChange);
    window.addEventListener('localStorageChange', handleCustomStorageChange as EventListener);

    return () => {
      window.removeEventListener('storage', handleStorageChange);
      window.removeEventListener('localStorageChange', handleCustomStorageChange as EventListener);
    };
  }, []);

  // Select model list based on current provider — shared with Prompt Enhancer /
  // Commit AI settings so the three surfaces never diverge.
  // customModelsVersion triggers recalculation when localStorage changes.
  const availableModels = useMemo(() => {
    let claudeMapping = null;
    try {
      claudeMapping = readClaudeModelMapping();
    } catch {
      claudeMapping = null;
    }
    return resolveProviderModels({
      provider: currentProvider,
      cliModels,
      cliCatalogHasEntries,
      claudeCustomModels: readCustomClaudeModels(),
      codexCustomModels: getCustomCodexModels(),
      claudeMapping,
      claudeReplaceBuiltInOptions: cliModelsReplaceBuiltIns,
    });
    // customModelsVersion intentionally forces re-read of localStorage customs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentProvider, customModelsVersion, cliModels, cliCatalogHasEntries, cliModelsReplaceBuiltIns]);

  const suppliers = codexSupplier?.suppliers;
  const pickerModels = useMemo(() => {
    if (currentProvider !== 'codex') return availableModels;
    const supplierNames = new Map(suppliers?.filter(supplier => supplier.available)
      .map(supplier => [supplier.id, supplier.name] as const));
    return availableModels.map(model => {
      if (!model.supplierId) return model;
      const supplierName = supplierNames.get(model.supplierId);
      const supplierLabel = supplierName
        ? t('settings.pluginModels.supplierSummary', { name: supplierName })
        : t('settings.pluginModels.supplierUnavailable');
      return {
        ...model,
        description: model.description ? `${model.description} · ${supplierLabel}` : supplierLabel,
      };
    });
  }, [availableModels, currentProvider, suppliers, t]);

  // When a dynamic model catalog arrives, ensure selection is a real entry.
  /**
   * Handle model selection
   */
  const handleModelSelect = useCallback((modelId: string) => {
    const supplierId = currentProvider === 'codex'
      ? availableModels.find(model => model.id === modelId)?.supplierId
      : undefined;
    const replacing = currentProvider === 'codex' && getCodexModelRestore() && !codexSupplier?.pending;
    if (currentProvider === 'codex' && isCodexModelSwitchPending() && !replacing) {
      codexSupplier?.refresh();
      addToast?.(t('settings.pluginModels.supplierSyncing'), 'warning');
      return;
    }
    if (supplierId && codexSupplier?.pending) {
      addToast?.(t('settings.pluginModels.supplierPending'), 'warning');
      return;
    }
    if (!supplierId) {
      if (replacing) setCodexModelSwitchPending(false);
      onModelSelect?.(modelId);
      return;
    }
    const supplier = codexSupplier?.suppliers.find(entry => entry.id === supplierId);
    if (!codexSupplier || !supplier?.available) {
      addToast?.(t('settings.pluginModels.supplierUnavailable'), 'warning');
      return;
    }
    if (isLoading || codexSupplier.busy) {
      addToast?.(t('settings.pluginModels.supplierBusy'), 'warning');
      return;
    }
    void codexSupplier.selectSupplier(supplierId, modelId).then(applied => {
      if (!applied) {
        const key = isCodexModelSwitchPending() ? 'settings.pluginModels.supplierSyncing' : 'settings.pluginModels.supplierSwitchFailed';
        addToast?.(t(key), 'warning');
      }
    });
  }, [currentProvider, availableModels, codexSupplier, onModelSelect, addToast, t, isLoading]);

  useEffect(() => {
    if (currentProvider === 'claude' && cliModelsLoaded && !cliModelsLoading && !cliModelsError) {
      const migrated = normalizeSessionClaudeModelId(selectedModel);
      if (migrated !== strip1MContextSuffix(selectedModel) && availableModels.some(model => model.id === migrated)) {
        onModelSelect?.(migrated);
        return;
      }
    }
    if (currentProvider === 'claude' && cliModelsLoaded && !cliModelsLoading && !cliModelsError
      && selectedModel.startsWith('ccs-claude-')
      && !availableModels.some(model => model.id === selectedModel)) {
      // A member was removed, or cc-switch left aggregation mode. Wait for the
      // real picker before replacing the saved route with a valid default.
      onModelSelect?.(cliDefaultModel ?? DEFAULT_CLAUDE_MODEL_ID);
      return;
    }
    // Switching from a provider with its own picker (e.g. DeepSeek) to one with the built-in
    // Claude list leaves that provider's model selected; sending it to Anthropic fails.
    // Snap a non-Claude id that is not in the list (built-ins + custom models) back to the default.
    if (currentProvider === 'claude' && cliModelsLoaded && !cliModelsLoading && !cliModelsReplaceBuiltIns
      && availableModels.length > 0 && onModelSelect) {
      const id = strip1MContextSuffix(selectedModel).trim().toLowerCase();
      const looksClaude = id.startsWith('claude-') || /^(opus|sonnet|haiku|fable|default|best|opusplan)$/.test(id);
      if (id && !looksClaude && !availableModels.some(model => strip1MContextSuffix(model.id) === strip1MContextSuffix(selectedModel))) {
        onModelSelect(cliDefaultModel ?? DEFAULT_CLAUDE_MODEL_ID);
        return;
      }
    }
    const isDynamicProvider = (currentProvider === 'claude' && cliModelsReplaceBuiltIns)
      || currentProvider === 'kimi' || currentProvider === 'minimax'
      || currentProvider === 'zcode'
      || currentProvider === 'opencode'
      || currentProvider === 'pi' || currentProvider === 'codex'
      || currentProvider === 'grok' || currentProvider === 'omp'
      || currentProvider === 'dsh' || currentProvider === 'gemini';
    if (!isDynamicProvider || (currentProvider === 'codex' && isCodexModelSwitchPending())) return;
    // Only correct once a *real* catalog arrived. Static fallback lists
    // (OPENCODE_MODELS = just "opencode-default", CODEX built-ins, …) must not
    // clobber the user's choice — especially when ChatScreen remounts after
    // leaving history and briefly shows the fallback before the cache/fetch
    // lands.
    if (!cliCatalogHasEntries) return;
    if (cliModelsLoading) return;
    if (!availableModels.length || !onModelSelect) return;
    // OMP roles are not in the model list (they live in ModeSelect), so an
    // active role must count as a valid selection — otherwise picking
    // 'smol' in the mode selector would be clobbered back to the default
    // the moment a catalog arrives.
    const exists = availableModels.some((model) => model.id === selectedModel)
      || (currentProvider === 'omp' && ompRoles.some((role) => role.id === selectedModel));
    if (!exists) {
      if (currentProvider === 'gemini') {
        // A persisted slug missing from the live catalog (deprecated server
        // side, stale localStorage) snaps back to 'auto' — and the correction
        // is said out loud instead of applied silently.
        const { next, vanished } = resolveVanishedGeminiSelection(
          selectedModel,
          availableModels,
          cliDefaultModel ?? availableModels[0].id,
        );
        onModelSelect(next);
        if (vanished) {
          addToast?.(t('models.gemini.vanishedSelection', { model: selectedModel }), 'warning');
        }
        return;
      }
      const next = cliDefaultModel ?? availableModels[0].id;
      if (currentProvider === 'codex') {
        const supplierId = availableModels.find(model => model.id === next)?.supplierId;
        if (supplierId) {
          // A vanished model is not a safe fallback while the new route is
          // unavailable or rejected. Keep the same send barrier as a restored tab.
          queueCodexModelRestore(next, supplierId, true, 'fallback');
          return;
        }
        if (codexSupplier?.pending) return;
      }
      handleModelSelect(next);
    }
  }, [
    availableModels,
    codexSupplier?.pending,
    handleModelSelect,
    currentProvider,
    onModelSelect,
    selectedModel,
    cliDefaultModel,
    cliCatalogHasEntries,
    cliModelsReplaceBuiltIns,
    cliModelsLoaded,
    cliModelsError,
    cliModelsLoading,
    ompRoles,
    addToast,
    t,
  ]);

  /**
   * Handle submit button click
   */
  const handleSubmitClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onSubmit?.();
  }, [onSubmit]);

  /**
   * Handle stop button click
   */
  const handleStopClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onStop?.();
  }, [onStop]);

  /**
   * Handle mode selection
   */
  const handleModeSelect = useCallback((mode: PermissionMode) => {
    onModeSelect?.(mode);
  }, [onModeSelect]);


  /**
   * Handle provider selection
   */
  const handleProviderSelect = useCallback((providerId: string) => {
    onProviderSelect?.(providerId);
  }, [onProviderSelect]);

  /**
   * Handle reasoning depth selection
   */
  const handleReasoningChange = useCallback((effort: ReasoningEffort) => {
    onReasoningChange?.(effort);
  }, [onReasoningChange]);

  /**
   * Handle Codex speed mode selection
   */
  const handleCodexFastModeChange = useCallback((mode: CodexFastMode) => {
    onCodexFastModeChange?.(mode);
  }, [onCodexFastModeChange]);

  const handleDshPresetChange = useCallback((preset: string) => {
    onDshPresetChange?.(preset);
  }, [onDshPresetChange]);

  const handleOmpApprovalModeChange = useCallback((mode: OmpApprovalMode) => {
    onOmpApprovalModeChange?.(mode);
  }, [onOmpApprovalModeChange]);

  /**
   * Handle enhance prompt button click
   */
  const handleEnhanceClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    onEnhancePrompt?.();
  }, [onEnhancePrompt]);

  // Collapse selector labels for every CLI when left cluster is about to hit the send cluster (10px).
  const { geminiSandbox = false } = useModelConfigToggles();
  const buttonAreaRef = useRef<HTMLDivElement>(null);
  const buttonAreaLeftRef = useRef<HTMLDivElement>(null);
  const buttonAreaRightRef = useRef<HTMLDivElement>(null);
  const selectorContentKey = [
    currentProvider,
    selectedModel,
    permissionMode,
    reasoningEffort,
    claudeUltracode,
    geminiSandbox,
    codexFastMode,
    dshPreset,
    ompApprovalMode,
    selectedAgent?.id ?? '',
    cliModelsLoading ? 'loading' : 'ready',
  ].join('|');
  const selectorsCompact = useToolbarSelectorCompact(
    buttonAreaRef,
    buttonAreaLeftRef,
    buttonAreaRightRef,
    selectorContentKey,
  );

  const stopLabel = isLoading ? t('chat.stopGeneration') : backgroundStopLabel;

  return (
    <div
      ref={buttonAreaRef}
      className={`button-area${selectorsCompact ? ' button-area--compact' : ''}`}
      data-provider={currentProvider}
    >
      {/* Left side: selectors */}
      <div ref={buttonAreaLeftRef} className="button-area-left">
        <ConfigSelect
          alwaysThinkingEnabled={alwaysThinkingEnabled}
          onToggleThinking={onToggleThinking}
          streamingEnabled={streamingEnabled}
          onStreamingEnabledChange={onStreamingEnabledChange}
          selectedAgent={selectedAgent}
          onAgentSelect={onAgentSelect}
          onOpenAgentSettings={onOpenAgentSettings}
          currentProvider={currentProvider}
        />
        <ProviderSelect
          value={currentProvider}
          onChange={handleProviderSelect}
          onOpenCliSettings={onOpenCliSettings}
          compact
        />
        <ModeSelect
          value={permissionMode}
          onChange={handleModeSelect}
          provider={currentProvider}
          codexNativeAutoReviewAvailable={codexNativeAutoReviewAvailable}
        />
        <ModelConfigSelect
          selectedModel={selectedModel}
          onModelSelect={handleModelSelect}
          models={pickerModels}
          currentProvider={currentProvider}
          loading={cliModelsLoading}
          reasoningCapabilitiesUnconfirmed={cliReasoningCapabilitiesUnconfirmed}
          error={cliModelsError}
          onRetry={() => refreshCliModels(currentProvider)}
          // Codex's catalog changes server-side without a CLI update; re-ask on every open.
          onOpen={currentProvider === 'codex' ? () => refreshCliModels('codex', { quiet: true }) : undefined}
          onAddModel={onAddModel}
          longContextEnabled={longContextEnabled}
          onLongContextChange={onLongContextChange}
          reasoningEffort={reasoningEffort}
          onReasoningChange={handleReasoningChange}
          claudeUltracode={claudeUltracode}
          onClaudeUltracodeChange={onClaudeUltracodeChange}
          codexFastMode={codexFastMode}
          onCodexFastModeChange={handleCodexFastModeChange}
          dshPreset={dshPreset}
          onDshPresetChange={handleDshPresetChange}
          ompApprovalMode={ompApprovalMode}
          onOmpApprovalModeChange={handleOmpApprovalModeChange}
        />
      </div>

      {/* Right side: tool buttons */}
      <div ref={buttonAreaRightRef} className="button-area-right">
        <div className="button-divider" />

        {/* Enhance prompt button */}
        <button
          className="enhance-prompt-button has-tooltip"
          onClick={handleEnhanceClick}
          disabled={disabled || !hasInputContent || isLoading || isEnhancing}
          data-tooltip={`${t('promptEnhancer.tooltip')} (${t('promptEnhancer.shortcut')})`}
          aria-label={t('promptEnhancer.tooltip')}
        >
          <span className={`codicon ${isEnhancing ? 'codicon-loading codicon-modifier-spin' : 'codicon-sparkle'}`} />
        </button>

        {/* Send/Stop button */}
        {isLoading || backgroundStopLabel ? (
          <button
            key="stop"
            className={`submit-button stop-button${backgroundStopLabel ? ' background-stop' : ''}`}
            onClick={handleStopClick}
            title={stopLabel}
            aria-label={stopLabel}
          >
            {!backgroundStopLabel && <span className="codicon codicon-debug-stop" aria-hidden="true" />}
          </button>
        ) : (
          <button
            className="submit-button"
            onClick={handleSubmitClick}
            disabled={disabled || !hasInputContent}
            title={t('chat.sendMessageEnter')}
          >
            <span className="codicon codicon-send" aria-hidden="true" />
          </button>
        )}
      </div>
    </div>
  );
};

export default ButtonArea;
