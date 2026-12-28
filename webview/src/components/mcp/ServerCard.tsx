import Pencil from 'kubai-icons-react/line/icons/pencil-line';
import Copy from 'kubai-icons-react/line/icons/copy';
import Trash from 'kubai-icons-react/line/icons/trash';
import Warning from 'kubai-icons-react/line/icons/triangle-alert';
import type { McpServer, McpServerStatusInfo } from '../../types/mcp';
import type { ServerToolsState, McpTool } from './types';
import { getStatusColor, getStatusText, isServerEnabled } from './utils';
import { isEmptyToolsResult } from './ServerToolsPanel';
import { ServerCardDetails } from './ServerCardDetails';
import { PreviewTrigger } from '../settings/preview/SettingRow';
import { ActionMenu, ListEntry, ListSwitch } from '../settings/shared/GroupedList';
import styles from '../settings/shared/grouped-list.module.less';

interface ServerCardProps {
  server: McpServer;
  isExpanded: boolean;
  isCodexMode: boolean;
  statusInfo?: McpServerStatusInfo;
  effectiveStatus?: McpServerStatusInfo['status'];
  toolsInfo?: ServerToolsState[string];
  t: (key: string, options?: Record<string, unknown>) => string;
  onToggleExpand: () => void;
  onToggleServer: (enabled: boolean) => void;
  onEdit: () => void;
  onDelete: () => void;
  onCopy: () => void;
  onLoadTools: (forceRefresh: boolean) => void;
  onCopyUrl: (url: string) => void;
  onToolHover: (tool: McpTool | null, position?: { x: number; y: number }) => void;
}

export function ServerCard({
  server, isExpanded, isCodexMode, statusInfo, effectiveStatus, toolsInfo, t, onToggleExpand,
  onToggleServer, onEdit, onDelete, onCopy, onLoadTools, onCopyUrl, onToolHover,
}: ServerCardProps) {
  const name = server.name || server.id;
  const enabled = isServerEnabled(server, isCodexMode);
  const empty = hasEmptyToolsWarning(effectiveStatus, toolsInfo, enabled);
  const status = getStatusText(server, effectiveStatus, isCodexMode, t);
  const statusColorStyle = {
    color: empty ? 'var(--color-warning)' : getStatusColor(server, effectiveStatus, isCodexMode),
  };
  const actions = [
    { label: t('chat.editConfig'), short: t('common.edit'), icon: <Pencil size={14} trigger="none" />, run: onEdit },
    { label: t('chat.copyConfig'), short: t('contextMenu.copy'), icon: <Copy size={14} trigger="none" />, run: onCopy },
    { label: t('chat.deleteServer'), short: t('common.delete'), icon: <Trash size={14} trigger="none" />, run: onDelete, danger: true },
  ];
  return (
    <ListEntry className="server-card" enabled={enabled} expanded={isExpanded} title={name} onExpand={onToggleExpand}
      label={<>
        {empty ? <Warning size={14} trigger="none" style={statusColorStyle} aria-label={t('mcp.noTools')} /> :
          <span className={styles.dot} style={statusColorStyle} title={status} aria-label={status} />}
        <span className={styles.name}>{name}</span>
      </>}
      controls={<>
        <ActionMenu label={t('settings.hooks.moreActions') + ' · ' + name} actions={actions} />
        <ListSwitch enabled={enabled} label={t('preview.mcp.name') + ' · ' + name}
          title={t(enabled ? 'chat.clickToDisable' : 'chat.clickToEnable')} onToggle={() => onToggleServer(!enabled)} />
      </>}>
      {() => <>
        <ServerCardDetails server={server} statusInfo={statusInfo} effectiveStatus={effectiveStatus}
          isConnected={effectiveStatus === 'connected'} isCodexMode={isCodexMode} toolsInfo={toolsInfo}
          statusColorStyle={statusColorStyle} t={t} onLoadTools={onLoadTools} onCopyUrl={onCopyUrl} onToolHover={onToolHover} />
        <div className={styles.actions}>
          <PreviewTrigger id="mcp" label={t('settings.lists.preview')} />
          {actions.map(action => (
            <button key={action.label} type="button" title={action.label} onClick={action.run}
              className={action.danger ? styles.danger : undefined}>
              {action.icon}{action.short}
            </button>
          ))}
        </div>
      </>}
    </ListEntry>
  );
}

export function hasEmptyToolsWarning(
  status: McpServerStatusInfo['status'] | undefined,
  toolsInfo: ServerToolsState[string] | undefined,
  enabled: boolean,
): boolean {
  return enabled && status === 'connected' && isEmptyToolsResult(toolsInfo);
}
