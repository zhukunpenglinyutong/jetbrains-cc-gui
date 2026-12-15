import React, { memo } from 'react';
import { useTranslation } from 'react-i18next';
import { useSessionSupplier } from '../../contexts/SessionSupplierContext';
import { useClaudePlanUsage } from '../../hooks/useClaudePlanUsage';
import { useCodexPlanUsageIndicator } from '../../hooks/useCodexPlanUsage';
import { refreshDevinQuota, useDevinPlanUsage } from '../../hooks/useDevinPlanUsage';
import { useGeminiPlanUsageIndicator } from '../../hooks/useGeminiPlanUsage';
import { useGrokPlanUsage } from '../../hooks/useGrokPlanUsage';
import { useOmpPlanUsage } from '../../hooks/useOmpPlanUsage';
import { SPECIAL_PROVIDER_IDS } from '../../types/provider';
import { PlanUsageIndicator } from './PlanUsageIndicator';

interface ContextToolsRightProps {
  currentProvider: string;
  /** Selected model id (OMP plan usage follows it; the gemini slug picks the quota billing family). */
  selectedModel?: string;
  hasMessages: boolean;
  onRewind?: () => void;
  statusPanelExpanded: boolean;
  onToggleStatusPanel?: () => void;
}

const CodexPlanUsage = memo(function CodexPlanUsage() {
  const { snapshot, status } = useCodexPlanUsageIndicator();
  if (status === 'idle') return null;
  return <PlanUsageIndicator snapshot={snapshot} status={status} windowStorageKey="ccgui.planUsage.codex.windowId" />;
});

function DevinPlanUsage() {
  const { t } = useTranslation();
  const { status, snapshot } = useDevinPlanUsage();
  const refresh = t('config.devinQuota.refresh');
  return (
    <>
      <PlanUsageIndicator
        snapshot={status === 'unavailable' ? { present: false, message: t('config.devinQuota.failed') } : snapshot}
        status={status}
        windowStorageKey="ccgui.planUsage.devin.windowId"
      />
      <button type="button" className="context-tool-btn has-tooltip" aria-label={refresh}
        data-tooltip={refresh} disabled={status === 'loading'} onClick={refreshDevinQuota}>
        <span className="codicon codicon-refresh" aria-hidden="true" />
      </button>
    </>
  );
}

function SessionCodexPlanUsage() {
  const session = useSessionSupplier();
  // The running turn keeps its supplier until it finishes, even if the next turn is rebound.
  const runtimeSupplierId = session?.busy ? session.activeSupplierId : session?.supplierId;
  if (session?.provider !== 'codex' || !session.bindingToken || runtimeSupplierId !== SPECIAL_PROVIDER_IDS.CODEX_CLI_LOGIN
    || !session.suppliers.some((supplier) => supplier.id === runtimeSupplierId && supplier.available)) {
    return null;
  }
  // A new binding must forget the previous reading instead of flashing it at the poll.
  return <CodexPlanUsage key={session.bindingToken} />;
}

/** Right side tools: plan usage, StatusPanel toggle and Rewind button. */
export const ContextToolsRight: React.FC<ContextToolsRightProps> = memo(({
  currentProvider,
  selectedModel,
  hasMessages,
  onRewind,
  statusPanelExpanded,
  onToggleStatusPanel,
}) => {
  const { t } = useTranslation();
  const isClaude = currentProvider === 'claude';
  const isGemini = currentProvider === 'gemini';
  const isGrok = currentProvider === 'grok';
  const isOmp = currentProvider === 'omp';
  const claudePlanUsage = useClaudePlanUsage(currentProvider);
  const geminiPlanUsage = useGeminiPlanUsageIndicator(currentProvider, selectedModel);
  const grokPlanUsage = useGrokPlanUsage(currentProvider);
  const ompPlanUsage = useOmpPlanUsage(currentProvider, selectedModel ?? '');

  return (
    <div className="context-tools-right">
      {isClaude && (
        <PlanUsageIndicator
          snapshot={claudePlanUsage.snapshot}
          status={claudePlanUsage.status}
        />
      )}
      {currentProvider === 'codex' && <SessionCodexPlanUsage />}
      {currentProvider === 'devin' && <DevinPlanUsage />}
      {isGemini && (
        <PlanUsageIndicator
          snapshot={geminiPlanUsage.snapshot}
          status={geminiPlanUsage.status}
          windowStorageKey="ccgui.planUsage.gemini.windowId"
        />
      )}
      {isGrok && (
        <PlanUsageIndicator
          snapshot={grokPlanUsage.snapshot}
          status={grokPlanUsage.status}
        />
      )}
      {isOmp && (
        <PlanUsageIndicator
          snapshot={ompPlanUsage.snapshot}
          status={ompPlanUsage.status}
        />
      )}

      {/* StatusPanel expand/collapse toggle - always visible */}
      {onToggleStatusPanel && (
        <button
          className={`context-tool-btn status-panel-toggle has-tooltip ${statusPanelExpanded ? 'expanded' : 'collapsed'}`}
          onClick={onToggleStatusPanel}
          data-tooltip={statusPanelExpanded ? t('statusPanel.collapse') : t('statusPanel.expand')}
          aria-label={statusPanelExpanded ? t('statusPanel.collapse') : t('statusPanel.expand')}
        >
          <span className={`codicon ${statusPanelExpanded ? 'codicon-chevron-down' : 'codicon-layers'}`} />
        </button>
      )}

      {/* Rewind button */}
      {currentProvider === 'claude' && onRewind && (
        <button
          className="context-tool-btn has-tooltip"
          onClick={onRewind}
          disabled={!hasMessages}
          data-tooltip={t('rewind.tooltip')}
          aria-label={t('rewind.tooltip')}
        >
          <span className="codicon codicon-discard" />
        </button>
      )}
    </div>
  );
});
