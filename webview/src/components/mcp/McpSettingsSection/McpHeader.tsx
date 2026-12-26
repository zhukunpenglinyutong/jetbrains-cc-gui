import FileText from 'kubai-icons-react/line/icons/file-text';
import Code from 'kubai-icons-react/line/icons/code';
import Package from 'kubai-icons-react/line/icons/package';
import Import from 'kubai-icons-react/line/icons/cloud-download';
import { ActionMenu, ListHeader, ListTabs } from '../../settings/shared/GroupedList';
import styles from '../../settings/shared/grouped-list.module.less';
import type { McpProvider } from '../providerSelection';

interface McpHeaderProps {
  t: (key: string, options?: Record<string, unknown>) => string;
  provider: McpProvider;
  counts: Partial<Record<McpProvider, number>>;
  onProviderChange: (value: McpProvider) => void;
  logCount: number;
  loading: boolean;
  canAdd: boolean;
  onShowHelp: () => void;
  onShowLog: () => void;
  onRefresh: () => void;
  onAddManual: () => void;
  onAddFromMarket: () => void;
  onImportFromCopilot: () => void;
}

export function McpHeader({
  t, provider, counts, onProviderChange, logCount, loading, canAdd, onShowHelp, onShowLog,
  onRefresh, onAddManual, onAddFromMarket, onImportFromCopilot,
}: McpHeaderProps) {
  const logTitle = `${t('mcp.logs.title')} (${logCount})`;
  return <>
    <ListHeader className="mcp-header" title={t('mcp.title')} shortTitle="MCP" help={t('mcp.whatIsMcp')} onHelp={onShowHelp}
      loading={loading} refresh={t('mcp.refreshStatus')} onRefresh={onRefresh}
      beforeRefresh={
        <button type="button" className={`${styles.tool} ${logCount ? styles.log : ''}`}
          onClick={onShowLog} title={logTitle} aria-label={logTitle}>
          <FileText size={15} trigger="none" aria-hidden />
        </button>
      }>
      <ActionMenu add disabled={!canAdd} label={t('mcp.add')} actions={[
        { label: t('mcp.manualConfig'), icon: <Code size={15} trigger="none" />, run: onAddManual },
        { label: t('mcp.addFromMarket'), icon: <Package size={15} trigger="none" />, run: onAddFromMarket },
        { label: t('mcp.import.menuLabel'), icon: <Import size={15} trigger="none" />, run: onImportFromCopilot },
      ]} />
    </ListHeader>
    <ListTabs<McpProvider> label={t('settings.hooks.provider')} value={provider} onChange={onProviderChange}
      options={[
        { value: 'codex', label: 'Codex', count: counts.codex },
        { value: 'claude', label: 'Claude Code', count: counts.claude },
      ]} />
  </>;
}
