import PencilLineIcon from 'kubai-icons-react/line/icons/pencil-line';
import CopyIcon from 'kubai-icons-react/line/icons/copy';
import TrashIcon from 'kubai-icons-react/line/icons/trash';
import ChevronRightIcon from 'kubai-icons-react/line/icons/chevron-right';
import ChevronDownIcon from 'kubai-icons-react/line/icons/chevron-down';
import { PreviewTrigger } from '../settings/preview/SettingRow';
/**
 * Server Card Header Component
 * Header row of a server card: expand toggle, icon, name, status badge,
 * edit/copy/delete action buttons, and the enable toggle switch
 */

import type { McpServer, McpServerStatusInfo } from '../../types/mcp';
import { getServerInitial } from './utils';
import { ServerCardStatusBadge } from './ServerCardStatusBadge';

export interface ServerCardHeaderProps {
  server: McpServer;
  isExpanded: boolean;
  enabled: boolean;
  effectiveStatus: McpServerStatusInfo['status'] | undefined;
  emptyToolsWarning: boolean;
  isCodexMode: boolean;
  iconStyle: React.CSSProperties;
  statusColorStyle: React.CSSProperties;
  t: (key: string, options?: Record<string, unknown>) => string;
  onToggleExpand: () => void;
  onToggleServer: (enabled: boolean) => void;
  onEdit: () => void;
  onCopy: () => void;
  onDelete: () => void;
}

/**
 * Server card header with identity, status badge, and action buttons
 */
export function ServerCardHeader({
  server,
  isExpanded,
  enabled,
  effectiveStatus,
  emptyToolsWarning,
  isCodexMode,
  iconStyle,
  statusColorStyle,
  t,
  onToggleExpand,
  onToggleServer,
  onEdit,
  onCopy,
  onDelete,
}: ServerCardHeaderProps) {
  return (
    <div className="card-header" onClick={onToggleExpand}>
      <div className="header-left-section">
        <button type="button" aria-expanded={isExpanded} aria-label={t(isExpanded ? 'common.collapse' : 'common.expand') + ' · ' + (server.name || server.id)} className="expand-icon">
          {isExpanded ? <ChevronDownIcon size={14} trigger="parent" /> : <ChevronRightIcon size={14} trigger="parent" />}
        </button>
        <div className="server-icon" style={iconStyle}>
          {getServerInitial(server)}
        </div>
        <PreviewTrigger id="mcp" label={server.name || server.id} />
        {/* Connection status indicator */}
        <ServerCardStatusBadge
          server={server}
          effectiveStatus={effectiveStatus}
          isCodexMode={isCodexMode}
          emptyToolsWarning={emptyToolsWarning}
          statusColorStyle={statusColorStyle}
          t={t}
        />
      </div>
      <div className="header-right-section" onClick={(e) => e.stopPropagation()}>
        {/* Edit button */}
        <button
          className="icon-btn edit-btn"
          onClick={(e) => {
            e.stopPropagation();
            onEdit();
          }}
          title={t('chat.editConfig')}
        >
          <PencilLineIcon size={15} trigger="parent" aria-hidden />
        </button>
        {/* Copy button */}
        <button
          className="icon-btn copy-btn"
          onClick={(e) => {
            e.stopPropagation();
            onCopy();
          }}
          title={t('chat.copyConfig')}
        >
          <CopyIcon size={15} trigger="parent" aria-hidden />
        </button>
        {/* Delete button */}
        <button
          className="icon-btn delete-btn"
          onClick={(e) => {
            e.stopPropagation();
            onDelete();
          }}
          title={t('chat.deleteServer')}
        >
          <TrashIcon size={15} trigger="parent" aria-hidden />
        </button>
        <label className="toggle-switch">
          <input
            type="checkbox"
            aria-label={t('preview.mcp.name') + ' · ' + (server.name || server.id)}
            checked={enabled}
            onChange={(e) => onToggleServer(e.target.checked)}
          />
          <span className="toggle-slider"></span>
        </label>
      </div>
    </div>
  );
}
