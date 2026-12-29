import type { TFunction } from 'i18next';
import type { CodexFastMode, DropdownItemData, DropdownPosition, OmpApprovalMode, PermissionMode, ReasoningEffort, SelectedAgent } from './types.js';
import type { TooltipState } from './hooks/useTooltip.js';
import type { EnhanceFeedback } from './hooks/usePromptEnhancer.js';
import type { EnterKeyRefs } from './utils/enterKeyGuard.js';
import { ButtonArea } from './ButtonArea.js';
import { CompletionDropdown } from './Dropdown/index.js';
import { PromptEnhancerDialog } from './PromptEnhancerDialog.js';

interface CompletionController {
  isOpen: boolean;
  position: DropdownPosition | null;
  items: DropdownItemData[];
  activeIndex: number;
  loading: boolean;
  close: () => void;
  selectIndex: (index: number) => void;
  handleMouseEnter: (index: number) => void;
}

export function ChatInputBoxFooter({
  disabled,
  hasInputContent,
  isLoading,
  backgroundStopLabel,
  isEnhancing,
  selectedModel,
  permissionMode,
  currentProvider,
  codexNativeAutoReviewAvailable = true,
  reasoningEffort,
  claudeUltracode,
  onClaudeUltracodeChange,
  codexFastMode,
  dshPreset,
  ompApprovalMode,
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
  alwaysThinkingEnabled,
  onToggleThinking,
  streamingEnabled,
  onStreamingEnabledChange,
  selectedAgent,
  onAgentSelect,
  onOpenAgentSettings,
  onAddModel,
  onClearAgent,
  onOpenCliSettings,
  longContextEnabled = true,
  onLongContextChange,
  addToast,
  fileCompletion,
  commandCompletion,
  agentCompletion,
  promptCompletion,
  dollarCommandCompletion,
  tooltip,
  promptEnhancer,
  t,
}: {
  disabled: boolean;
  hasInputContent: boolean;
  isLoading: boolean;
  backgroundStopLabel?: string;
  isEnhancing: boolean;
  selectedModel: string;
  permissionMode: PermissionMode;
  currentProvider: string;
  codexNativeAutoReviewAvailable?: boolean;
  reasoningEffort: ReasoningEffort;
  claudeUltracode?: boolean;
  onClaudeUltracodeChange?: (enabled: boolean) => void;
  codexFastMode?: CodexFastMode;
  dshPreset?: string;
  ompApprovalMode?: OmpApprovalMode;
  onSubmit: () => void;
  onStop?: () => void;
  onModeSelect?: (mode: PermissionMode) => void;
  onModelSelect?: (modelId: string) => void;
  onProviderSelect?: (providerId: string) => void;
  onReasoningChange?: (effort: ReasoningEffort) => void;
  onCodexFastModeChange?: (mode: CodexFastMode) => void;
  onDshPresetChange?: (preset: string) => void;
  onOmpApprovalModeChange?: (mode: OmpApprovalMode) => void;
  onEnhancePrompt: () => void;
  alwaysThinkingEnabled?: boolean;
  onToggleThinking?: (enabled: boolean) => void;
  streamingEnabled?: boolean;
  onStreamingEnabledChange?: (enabled: boolean) => void;
  selectedAgent?: SelectedAgent | null;
  onAgentSelect?: (agent: SelectedAgent) => void;
  onOpenAgentSettings?: () => void;
  onAddModel?: () => void;
  onClearAgent: () => void;
  onOpenCliSettings?: () => void;
  longContextEnabled?: boolean;
  onLongContextChange?: (enabled: boolean) => void;
  addToast?: (message: string, type: 'info' | 'success' | 'warning' | 'error') => void;
  fileCompletion: CompletionController;
  commandCompletion: CompletionController;
  agentCompletion: CompletionController;
  promptCompletion: CompletionController;
  dollarCommandCompletion?: CompletionController;
  tooltip: TooltipState | null;
  promptEnhancer: {
    isOpen: boolean;
    isLoading: boolean;
    editableRef: React.RefObject<HTMLDivElement | null>;
    enterKeyRefs: EnterKeyRefs;
    originalPrompt: string;
    enhancedPrompt: string;
    feedback?: EnhanceFeedback | null;
    usageInfo?: {
      provider: string | null;
      model: string | null;
      resolutionSource: 'manual' | 'auto' | 'unavailable' | null;
    } | null;
    onUseEnhanced: () => void;
    onKeepOriginal: () => void;
    onClose: () => void;
    onOpenSettings?: () => void;
  };
  t: TFunction;
}) {
  return (
    <>
      {/* Bottom button area */}
      <ButtonArea
        disabled={disabled || isLoading}
        hasInputContent={hasInputContent}
        isLoading={isLoading}
        backgroundStopLabel={backgroundStopLabel}
        isEnhancing={isEnhancing}
        selectedModel={selectedModel}
        permissionMode={permissionMode}
        currentProvider={currentProvider}
        codexNativeAutoReviewAvailable={codexNativeAutoReviewAvailable}
        reasoningEffort={reasoningEffort}
        claudeUltracode={claudeUltracode}
        onClaudeUltracodeChange={onClaudeUltracodeChange}
        codexFastMode={codexFastMode}
        dshPreset={dshPreset}
        ompApprovalMode={ompApprovalMode}
        onSubmit={onSubmit}
        onStop={onStop}
        onModeSelect={onModeSelect}
        onModelSelect={onModelSelect}
        onProviderSelect={onProviderSelect}
        onReasoningChange={onReasoningChange}
        onCodexFastModeChange={onCodexFastModeChange}
        onDshPresetChange={onDshPresetChange}
        onOmpApprovalModeChange={onOmpApprovalModeChange}
        onEnhancePrompt={onEnhancePrompt}
        alwaysThinkingEnabled={alwaysThinkingEnabled}
        onToggleThinking={onToggleThinking}
        streamingEnabled={streamingEnabled}
        onStreamingEnabledChange={onStreamingEnabledChange}
        selectedAgent={selectedAgent}
        onAgentSelect={(agent) => onAgentSelect?.(agent)}
        onOpenAgentSettings={onOpenAgentSettings}
        onAddModel={onAddModel}
        onClearAgent={onClearAgent}
        onOpenCliSettings={onOpenCliSettings}
        longContextEnabled={longContextEnabled}
        onLongContextChange={onLongContextChange}
        addToast={addToast}
      />

      {/* @ file reference dropdown menu */}
      <CompletionDropdown
        isVisible={fileCompletion.isOpen}
        position={fileCompletion.position}
        items={fileCompletion.items}
        selectedIndex={fileCompletion.activeIndex}
        loading={fileCompletion.loading}
        emptyText={t('chat.noMatchingFiles')}
        onClose={fileCompletion.close}
        onSelect={(_, index) => fileCompletion.selectIndex(index)}
        onMouseEnter={fileCompletion.handleMouseEnter}
      />

      {/* / slash command dropdown menu */}
      <CompletionDropdown
        isVisible={commandCompletion.isOpen}
        position={commandCompletion.position}
        width={450}
        items={commandCompletion.items}
        selectedIndex={commandCompletion.activeIndex}
        loading={commandCompletion.loading}
        emptyText={t('chat.noMatchingCommands')}
        onClose={commandCompletion.close}
        onSelect={(_, index) => commandCompletion.selectIndex(index)}
        onMouseEnter={commandCompletion.handleMouseEnter}
      />

      {/* # agent selection dropdown menu */}
      <CompletionDropdown
        isVisible={agentCompletion.isOpen}
        position={agentCompletion.position}
        width={350}
        items={agentCompletion.items}
        selectedIndex={agentCompletion.activeIndex}
        loading={agentCompletion.loading}
        emptyText={t('chat.noAvailableAgents')}
        onClose={agentCompletion.close}
        onSelect={(_, index) => agentCompletion.selectIndex(index)}
        onMouseEnter={agentCompletion.handleMouseEnter}
      />

      {/* ! prompt selection dropdown menu */}
      <CompletionDropdown
        isVisible={promptCompletion.isOpen}
        position={promptCompletion.position}
        width={400}
        items={promptCompletion.items}
        selectedIndex={promptCompletion.activeIndex}
        loading={promptCompletion.loading}
        emptyText={t('settings.prompt.noPromptsDropdown')}
        onClose={promptCompletion.close}
        onSelect={(_, index) => promptCompletion.selectIndex(index)}
        onMouseEnter={promptCompletion.handleMouseEnter}
      />

      {/* Codex command and skill dropdown menu, available from both / and $ */}
      {dollarCommandCompletion && (
        <CompletionDropdown
          isVisible={dollarCommandCompletion.isOpen}
          position={dollarCommandCompletion.position}
          width={400}
          items={dollarCommandCompletion.items}
          selectedIndex={dollarCommandCompletion.activeIndex}
          loading={dollarCommandCompletion.loading}
          emptyText={t('chat.noMatchingCommands')}
          onClose={dollarCommandCompletion.close}
          onSelect={(_, index) => dollarCommandCompletion.selectIndex(index)}
          onMouseEnter={dollarCommandCompletion.handleMouseEnter}
        />
      )}

      {/* Floating Tooltip (uses Portal or Fixed positioning to break overflow limit) */}
      {tooltip && tooltip.visible && (() => {
        const tooltipStyle: React.CSSProperties = {
          top: `${tooltip.top}px`,
          left: `${tooltip.left}px`,
          width: tooltip.width ? `${tooltip.width}px` : undefined,
          // @ts-expect-error CSS custom properties
          '--tooltip-tx': tooltip.tx || '-50%',
          '--arrow-left': tooltip.arrowLeft || '50%',
        };
        return (
        <div
          className={`tooltip-popup ${tooltip.isBar ? 'tooltip-bar' : ''}`}
          style={tooltipStyle}
        >
          {tooltip.text}
        </div>
        );
      })()}

      {/* Prompt enhancer dialog */}
      <PromptEnhancerDialog
        isOpen={promptEnhancer.isOpen}
        isLoading={promptEnhancer.isLoading}
        editableRef={promptEnhancer.editableRef}
        enterKeyRefs={promptEnhancer.enterKeyRefs}
        originalPrompt={promptEnhancer.originalPrompt}
        enhancedPrompt={promptEnhancer.enhancedPrompt}
        feedback={promptEnhancer.feedback}
        usageInfo={promptEnhancer.usageInfo}
        onUseEnhanced={promptEnhancer.onUseEnhanced}
        onKeepOriginal={promptEnhancer.onKeepOriginal}
        onClose={promptEnhancer.onClose}
        onOpenSettings={promptEnhancer.onOpenSettings}
      />
    </>
  );
}
