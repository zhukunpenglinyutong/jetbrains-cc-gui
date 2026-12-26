/**
 * MCP server list panel with loading and empty states
 */

import { useMemo, useState, type ReactNode } from 'react';
import { FilterEmpty, ListGroup, ListSearch, ListSummary } from '../../settings/shared/GroupedList';
import styles from '../../settings/shared/grouped-list.module.less';
import { getServerStatusInfo, getStatusLabel, isServerEnabled } from '../utils';
import type { McpServer, McpServerStatusInfo } from '../../../types/mcp';
import type { ServerToolsState, McpTool } from '../types';
import { ServerCard } from '../ServerCard';

const statuses = ['connected', 'needs-auth', 'failed', 'pending', 'unknown', 'disabled'] as const;
type Status = typeof statuses[number];
type StatusFilter = 'all' | Status;

export interface McpServerListProps {
  servers: McpServer[];
  loading: boolean;
  expandedServers: Set<string>;
  isCodexMode: boolean;
  serverStatus: Map<string, McpServerStatusInfo>;
  header: ReactNode;
  serverTools: ServerToolsState;
  t: (key: string, options?: Record<string, unknown>) => string;
  onToggleExpand: (serverId: string) => void;
  onToggleServer: (server: McpServer, enabled: boolean) => void;
  onEdit: (server: McpServer) => void;
  onDelete: (server: McpServer) => void;
  onCopyConfig: (server: McpServer) => void;
  onLoadTools: (server: McpServer, forceRefresh: boolean) => void;
  onCopyUrl: (url: string) => void;
  onToolHover: (tool: McpTool | null, position: { x: number; y: number } | undefined, serverId: string) => void;
}

export function McpServerList({
  servers,
  loading,
  expandedServers,
  isCodexMode,
  serverStatus,
  header,
  serverTools,
  t,
  onToggleExpand,
  onToggleServer,
  onEdit,
  onDelete,
  onCopyConfig,
  onLoadTools,
  onCopyUrl,
  onToolHover,
}: McpServerListProps) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<StatusFilter>('all');
  const groups = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matches = (text?: string) => typeof text === 'string' && text.toLocaleLowerCase().includes(needle);
    const result = new Map<Status, { server: McpServer; info?: McpServerStatusInfo }[]>();
    for (const server of servers) {
      const tools = serverTools[server.id]?.tools;
      if (needle && ![server.id, server.name, server.description].some(matches)
        && !tools?.some(tool => matches(tool.name))) continue;
      const info = getServerStatusInfo(server, serverStatus);
      const statusFromBridge = info?.status;
      let status: Status = statusFromBridge && statuses.includes(statusFromBridge) ? statusFromBridge : 'unknown';
      // A pending handshake can already have a successful tool response.
      if (!isServerEnabled(server, isCodexMode)) status = 'disabled';
      else if (status === 'pending' && tools?.length) status = 'connected';
      const group = result.get(status) ?? [];
      group.push({ server, info });
      result.set(status, group);
    }
    return result;
  }, [query, servers, serverTools, serverStatus, isCodexMode]);
  const count = (status: Status) => groups.get(status)?.length ?? 0;
  const total = statuses.reduce((sum, status) => sum + count(status), 0);
  const visible = filter === 'all' ? total : count(filter);
  return <>
    <div className={styles.header}>
      {header}
      <ListSearch<StatusFilter> query={query} onQueryChange={setQuery} placeholder={t('settings.lists.serverSearch')}
        value={filter} onChange={setFilter} label={t('mcp.connectionStatus')} options={[
          { value: 'all', label: t('settings.lists.allStates'), count: total },
          ...statuses.map(value => ({ value, label: getStatusLabel(value, t), count: count(value) })),
        ]} />
    </div>
    <div className={styles.body} key={filter + ':' + query}>
      {statuses.map(status => {
        const rows = groups.get(status);
        if (!rows || (filter !== 'all' && filter !== status)) return null;
        return <ListGroup key={status} title={getStatusLabel(status, t)} count={rows.length}>
          {rows.map(({ server, info }) => (
            <ServerCard
              key={server.id}
              server={server}
              isExpanded={expandedServers.has(server.id)}
              isCodexMode={isCodexMode}
              statusInfo={info}
              effectiveStatus={status === 'unknown' ? undefined : status}
              toolsInfo={serverTools[server.id]}
              t={t}
              onToggleExpand={() => onToggleExpand(server.id)}
              onToggleServer={enabled => onToggleServer(server, enabled)}
              onEdit={() => onEdit(server)}
              onDelete={() => onDelete(server)}
              onCopy={() => onCopyConfig(server)}
              onLoadTools={forceRefresh => onLoadTools(server, forceRefresh)}
              onCopyUrl={onCopyUrl}
              onToolHover={(tool, position) => onToolHover(tool, position, server.id)}
            />
          ))}
        </ListGroup>;
      })}
      {!visible && (loading ? <div className={styles.empty}>{t('mcp.loading')}</div>
        : query || filter !== 'all' ? <FilterEmpty onReset={() => { setQuery(''); setFilter('all'); }} />
        : <div className={styles.empty}>{t('mcp.noServers')}<p>{t('mcp.addServerHint')}</p></div>)}
    </div>
    <ListSummary total={visible} active={filter === 'all' || filter === 'connected' ? count('connected') : 0} connections />
  </>;
}
