import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDropdownPosition } from '../../../hooks/useDropdownPosition';
import { readClaudeModelMapping } from '../../../utils/claudeModelMapping';
import { useOmpRoles } from '../../../hooks/providers/useCliModels';
import { useReasoningEffortGuard, type OmpReasoningCatalog } from '../reasoningUtils';
import {
  AVAILABLE_MODELS,
  OMP_APPROVAL_DEFAULT,
  type CodexFastMode,
  type ModelInfo,
  type OmpApprovalMode,
  type ReasoningEffort,
} from '../types';
import { ModelConfigDropdown } from './ModelConfigDropdown';
import { ModelConfigTrigger } from './ModelConfigTrigger';
import { useModelConfigSubmenu } from './useModelConfigSubmenu';
import { useCurrentModel, useModelConfigRows, useModelConfigSummary } from './useModelConfigSummary';
import { useModelConfigToggles } from '../../../contexts/ModelConfigTogglesContext';

export {
  SUBMENU_HOVER_DELAY_MS,
  SUBMENU_TRIGGER_DELAY_MS,
} from './useModelConfigSubmenu';

const WRAPPER_STYLE: React.CSSProperties = { position: 'relative', display: 'inline-block' };

interface ModelConfigSelectProps {
  selectedModel: string;
  onModelSelect: (modelId: string) => void;
  models?: ModelInfo[];
  currentProvider?: string;
  loading?: boolean;
  reasoningCapabilitiesUnconfirmed?: boolean;
  error?: string | null;
  onRetry?: () => void;
  /** Called each time the popover opens, e.g. to refresh a live catalog. */
  onOpen?: () => void;
  onAddModel?: () => void;
  longContextEnabled?: boolean;
  onLongContextChange?: (enabled: boolean) => void;
  reasoningEffort?: ReasoningEffort;
  onReasoningChange?: (effort: ReasoningEffort) => void;
  claudeUltracode?: boolean;
  onClaudeUltracodeChange?: (enabled: boolean) => void;
  geminiSandbox?: boolean;
  onGeminiSandboxChange?: (enabled: boolean) => void;
  codexFastMode?: CodexFastMode;
  onCodexFastModeChange?: (mode: CodexFastMode) => void;
  dshPreset?: string;
  onDshPresetChange?: (preset: string) => void;
  ompApprovalMode?: OmpApprovalMode;
  onOmpApprovalModeChange?: (mode: OmpApprovalMode) => void;
}

/**
 * Model-settings selector: one summary trigger whose popover keeps the model
 * list flat at the top; the function rows (1M context / Codex speed / DSH
 * preset / effort) sit below it, next to the trigger. Rows that offer a
 * choice open fly-out submenus beside them.
 */
export const ModelConfigSelect = ({
  selectedModel,
  onModelSelect,
  models = AVAILABLE_MODELS,
  currentProvider = 'claude',
  loading = false,
  reasoningCapabilitiesUnconfirmed = false,
  error = null,
  onRetry,
  onOpen,
  onAddModel,
  longContextEnabled = true,
  onLongContextChange,
  reasoningEffort = 'high',
  onReasoningChange,
  claudeUltracode = false,
  onClaudeUltracodeChange,
  geminiSandbox,
  onGeminiSandboxChange,
  codexFastMode = 'normal',
  onCodexFastModeChange,
  dshPreset = '',
  onDshPresetChange,
  ompApprovalMode = OMP_APPROVAL_DEFAULT,
  onOmpApprovalModeChange,
}: ModelConfigSelectProps) => {
  const { t } = useTranslation();
  const [isOpen, setIsOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const {
    activeSubmenu,
    effortTriggerRef,
    speedTriggerRef,
    presetTriggerRef,
    approvalTriggerRef,
    openSubmenu,
    scheduleSubmenu,
    retainActiveSubmenu,
    resetSubmenu,
  } = useModelConfigSubmenu();

  const { positionedStyle: mainPositionedStyle, maxHeight: mainMaxHeight, recalculate: mainRecalculate } = useDropdownPosition({
    buttonRef,
    dropdownRef,
    preferredAlignment: 'right',
    // Mirrors .model-config-dropdown's CSS floor so the measured and rendered widths agree.
    minWidth: 280,
  });

  const handleReasoningChange = useCallback((effort: ReasoningEffort) => {
    onReasoningChange?.(effort);
  }, [onReasoningChange]);

  const currentModel = useCurrentModel(models, selectedModel, currentProvider);
  const ompRoles = useOmpRoles();
  const ompCatalog = useMemo<OmpReasoningCatalog>(() => ({ models, roles: ompRoles }), [models, ompRoles]);

  const { isVisible: showEffort, currentLevel } = useReasoningEffortGuard(
    reasoningEffort,
    handleReasoningChange,
    selectedModel,
    currentProvider,
    ompCatalog,
    currentModel?.supportedReasoningEfforts,
    reasoningCapabilitiesUnconfirmed,
  );

  const modelMapping = readClaudeModelMapping();
  const togglesCtx = useModelConfigToggles();
  const effectiveGeminiSandbox = geminiSandbox ?? togglesCtx.geminiSandbox ?? false;
  const effectiveOnGeminiSandboxChange = onGeminiSandboxChange ?? togglesCtx.onGeminiSandboxChange;
  const showUltracode = currentProvider === 'claude' && !!onClaudeUltracodeChange;
  const showGeminiSandbox = currentProvider === 'gemini' && !!effectiveOnGeminiSandboxChange;
  const {
    show1MContext,
    showContextRow,
    showEffortRow,
    showSpeed,
    showPreset,
    showApproval,
    contextSupported,
    showDivider,
  } = useModelConfigRows({
    selectedModel,
    currentProvider,
    longContextEnabled,
    onLongContextChange,
    onReasoningChange,
    onCodexFastModeChange,
    onDshPresetChange,
    onOmpApprovalModeChange,
    showEffort,
  });
  const {
    speedLabel,
    dshPresetLabel,
    ompApprovalLabel,
    effortLabel,
    summaryText,
  } = useModelConfigSummary({
    t,
    selectedModel,
    currentModel,
    currentProvider,
    modelMapping,
    longContextEnabled,
    codexFastMode,
    claudeUltracode,
    geminiSandbox: effectiveGeminiSandbox,
    dshPreset,
    ompApprovalMode,
    show1MContext,
    showEffortRow,
    showSpeed,
    showPreset,
    showApproval,
    showUltracode,
    showGeminiSandbox,
    currentLevel,
  });

  const closeMenu = useCallback(() => {
    resetSubmenu();
    setIsOpen(false);
  }, [resetSubmenu]);

  const handleToggle = useCallback((event: React.MouseEvent) => {
    event.stopPropagation();
    const nextOpen = !isOpen;
    setIsOpen(nextOpen);
    resetSubmenu();
    if (nextOpen) {
      mainRecalculate();
      onOpen?.();
    }
  }, [resetSubmenu, isOpen, mainRecalculate, onOpen]);

  const closeMenuOnOutsideClick = useEffectEvent(closeMenu);

  useEffect(() => {
    if (!isOpen) return;

    let armed = false;
    const timer = setTimeout(() => { armed = true; }, 0);
    const handleClickOutside = (event: MouseEvent) => {
      if (!armed) return;
      if (
        dropdownRef.current
        && !dropdownRef.current.contains(event.target as Node)
        && buttonRef.current
        && !buttonRef.current.contains(event.target as Node)
      ) {
        closeMenuOnOutsideClick();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [isOpen]);

  useLayoutEffect(() => {
    if (isOpen) {
      mainRecalculate();
      window.addEventListener('resize', mainRecalculate);
      return () => window.removeEventListener('resize', mainRecalculate);
    }
  }, [isOpen, mainRecalculate, showEffortRow, showSpeed, showPreset, showApproval, showContextRow, showUltracode, showGeminiSandbox]);

  return (
    <div style={WRAPPER_STYLE}>
      <ModelConfigTrigger
        buttonRef={buttonRef}
        isOpen={isOpen}
        summaryText={summaryText}
        currentModel={currentModel}
        currentProvider={currentProvider}
        modelMapping={modelMapping}
        onToggle={handleToggle}
      />

      {isOpen && (
        <ModelConfigDropdown
          dropdownRef={dropdownRef}
          positionedStyle={mainPositionedStyle}
          maxHeight={mainMaxHeight}
          onMouseOverCapture={retainActiveSubmenu}
          onClose={closeMenu}
          selectedModel={selectedModel}
          onModelSelect={onModelSelect}
          models={models}
          currentProvider={currentProvider}
          loading={loading}
          error={error}
          onRetry={onRetry}
          onAddModel={onAddModel}
          longContextEnabled={longContextEnabled}
          onLongContextChange={onLongContextChange}
          showDivider={showDivider || showUltracode || showGeminiSandbox}
          showUltracode={showUltracode}
          claudeUltracode={claudeUltracode}
          onClaudeUltracodeChange={onClaudeUltracodeChange}
          showGeminiSandbox={showGeminiSandbox}
          geminiSandbox={effectiveGeminiSandbox}
          onGeminiSandboxChange={effectiveOnGeminiSandboxChange}
          showContextRow={showContextRow}
          contextSupported={contextSupported}
          showSpeed={showSpeed}
          codexFastMode={codexFastMode}
          onCodexFastModeChange={onCodexFastModeChange}
          speedLabel={speedLabel}
          showPreset={showPreset}
          dshPreset={dshPreset}
          onDshPresetChange={onDshPresetChange}
          dshPresetLabel={dshPresetLabel}
          showApproval={showApproval}
          ompApprovalMode={ompApprovalMode}
          onOmpApprovalModeChange={onOmpApprovalModeChange}
          ompApprovalLabel={ompApprovalLabel}
          showEffortRow={showEffortRow}
          supportedReasoningEfforts={currentModel?.supportedReasoningEfforts}
          reasoningCapabilitiesUnconfirmed={reasoningCapabilitiesUnconfirmed}
          reasoningEffort={reasoningEffort}
          onReasoningChange={handleReasoningChange}
          ompCatalog={ompCatalog}
          effortLabel={effortLabel}
          activeSubmenu={activeSubmenu}
          effortTriggerRef={effortTriggerRef}
          speedTriggerRef={speedTriggerRef}
          presetTriggerRef={presetTriggerRef}
          approvalTriggerRef={approvalTriggerRef}
          scheduleSubmenu={scheduleSubmenu}
          openSubmenu={openSubmenu}
        />
      )}
    </div>
  );
};

export default ModelConfigSelect;
