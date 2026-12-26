/**
 * Server Data Loading and Initialization Hook
 * Manages loading of server list, status, and cache
 */

import { useState, useEffect, useRef, useCallback } from 'react';
import type { McpServer, McpServerStatusInfo, ServerToolsState, RefreshLog, CacheKeys } from '../types';
import { sendToJava } from '../../../utils/bridge';
import { clearToolsCache, readCache, readToolsCache, writeCache } from '../utils';
import { isServerEnabled } from '../utils/serverUtils';

const TERMINAL_DISCONNECT_STATUSES = new Set<McpServerStatusInfo['status']>([
  'failed',
  'needs-auth',
  'disabled',
]);

function normalizeServerKey(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? '';
}

function getTerminalStatusNames(statusList: McpServerStatusInfo[]): Set<string> {
  return new Set(
    statusList.flatMap((status) => {
      if (!TERMINAL_DISCONNECT_STATUSES.has(status.status)) return [];
      const name = normalizeServerKey(status.name);
      return name ? [name] : [];
    }),
  );
}

function readLastServerId(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function getTerminalServerIds(servers: McpServer[], terminalStatusNames: Set<string>): string[] {
  if (terminalStatusNames.size === 0) {
    return [];
  }

  return servers.flatMap((server) => {
    if (terminalStatusNames.has(normalizeServerKey(server.id))
      || terminalStatusNames.has(normalizeServerKey(server.name))) {
      return [server.id];
    }
    return [];
  });
}

export interface UseServerDataOptions {
  isCodexMode: boolean;
  messagePrefix: string;
  cacheKeys: CacheKeys;
  t: (key: string, options?: Record<string, unknown>) => string;
  onLog: (message: string, type: RefreshLog['type'], details?: string, serverName?: string, requestInfo?: string, errorReason?: string) => void;
}

export interface UseServerDataReturn {
  // State
  servers: McpServer[];
  sourceToken?: string;
  serverStatus: Map<string, McpServerStatusInfo>;
  loading: boolean;
  statusLoading: boolean;
  serverTools: ServerToolsState;
  expandedServers: Set<string>;

  // State update functions
  setServers: React.Dispatch<React.SetStateAction<McpServer[]>>;
  setServerStatus: React.Dispatch<React.SetStateAction<Map<string, McpServerStatusInfo>>>;
  setServerTools: React.Dispatch<React.SetStateAction<ServerToolsState>>;
  setExpandedServers: React.Dispatch<React.SetStateAction<Set<string>>>;

  // Data loading functions
  loadServers: (refreshExpandedTools?: boolean) => void;
  loadServerStatus: () => void;
  loadServerTools: (server: McpServer, forceRefresh?: boolean) => void;
}

/**
 * Server Data Loading and Initialization Hook
 */
export function useServerData({
  isCodexMode,
  messagePrefix,
  cacheKeys,
  t,
  onLog
}: UseServerDataOptions): UseServerDataReturn {
  // State
  const [sourceToken, setSourceToken] = useState<string>();
  const [servers, setServersState] = useState<McpServer[]>([]);
  const [serverStatus, setServerStatus] = useState<Map<string, McpServerStatusInfo>>(new Map());
  const [loading, setLoading] = useState(true);
  const [statusLoading, setStatusLoading] = useState(false);
  const [serverTools, setServerTools] = useState<ServerToolsState>({});
  const [expandedServers, setExpandedServersState] = useState<Set<string>>(new Set());

  // Refs
  const refreshTimersRef = useRef<number[]>([]);
  const serversRef = useRef<McpServer[]>([]);
  const expandedServersRef = useRef<Set<string>>(new Set());
  const refreshExpandedToolsRef = useRef(false);
  const restoreExpandedRef = useRef(true);
  const setExpandedServers = useCallback((value: React.SetStateAction<Set<string>>) => {
    const next = typeof value === 'function' ? value(expandedServersRef.current) : value;
    expandedServersRef.current = next;
    setExpandedServersState(next);
  }, []);
  const terminalStatusNamesRef = useRef<Set<string>>(new Set());

  const setServers = useCallback((value: React.SetStateAction<McpServer[]>) => {
    // serversRef always holds the latest list, so functional updates can be
    // resolved synchronously here instead of inside the state updater.
    const next = typeof value === 'function' ? value(serversRef.current) : value;
    serversRef.current = next;
    setServersState(next);
  }, []);

  const clearToolsForTerminalStatuses = useCallback((
    currentServers: McpServer[],
    terminalStatusNames: Set<string>,
  ) => {
    const terminalServerIds = getTerminalServerIds(currentServers, terminalStatusNames);
    if (terminalServerIds.length === 0) {
      return;
    }

    terminalServerIds.forEach((serverId) => clearToolsCache(serverId, cacheKeys));
    setServerTools((previous) => {
      const next = { ...previous };
      terminalServerIds.forEach((serverId) => {
        delete next[serverId];
      });
      return next;
    });
  }, [cacheKeys]);

  // Load server list
  const loadServers = useCallback((refreshExpandedTools = false) => {
    // A plain reload must not cancel a refresh that is still waiting for its catalog.
    refreshExpandedToolsRef.current = refreshExpandedToolsRef.current || refreshExpandedTools;
    setLoading(true);
    onLog(
      t('mcp.logs.loadingServers'),
      'info',
      undefined,
      undefined,
      `get_${messagePrefix}mcp_servers request to backend`
    );
    sendToJava(`get_${messagePrefix}mcp_servers`, {});
  }, [messagePrefix, t, onLog]);

  // Load server status
  const loadServerStatus = useCallback(() => {
    setStatusLoading(true);
    onLog(
      t('mcp.logs.refreshingStatus'),
      'info',
      undefined,
      undefined,
      `get_${messagePrefix}mcp_server_status request to backend`,
      `Querying MCP server connection status via ${isCodexMode ? 'Codex' : 'Claude'} SDK`
    );
    sendToJava(`get_${messagePrefix}mcp_server_status`, {});
  }, [messagePrefix, isCodexMode, t, onLog]);

  // Load server tools list
  const loadServerTools = useCallback((server: McpServer, forceRefresh = false) => {
    // Check cache (unless force refresh)
    if (!forceRefresh) {
      const cachedTools = readToolsCache(server.id, cacheKeys);
      if (cachedTools && cachedTools.length > 0) {
        setServerTools(prev => ({
          ...prev,
          [server.id]: {
            tools: cachedTools,
            loading: false,
            error: undefined
          }
        }));
        onLog(
          t('mcp.logs.loadedToolsFromCache', { name: server.name || server.id, count: cachedTools.length }),
          'info',
          undefined,
          server.name || server.id
        );
        return;
      }
    }

    // Set loading state
    setServerTools(prev => ({
      ...prev,
      [server.id]: {
        tools: [],
        loading: true,
        error: undefined
      }
    }));

    onLog(
      forceRefresh
        ? t('mcp.logs.forceRefreshingTools', { name: server.name || server.id })
        : t('mcp.logs.loadingTools', { name: server.name || server.id }),
      'info',
      undefined,
      server.name || server.id,
      `get_${messagePrefix}mcp_server_tools request to backend`
    );

    sendToJava(`get_${messagePrefix}mcp_server_tools`, { serverId: server.id, forceRefresh });
  }, [cacheKeys, messagePrefix, t, onLog]);

  // Initialization and data loading
  useEffect(() => {
    const clearRefreshTimers = () => {
      refreshTimersRef.current.forEach((timerId) => window.clearTimeout(timerId));
      refreshTimersRef.current = [];
    };

    terminalStatusNamesRef.current = new Set();
    refreshExpandedToolsRef.current = false;
    setSourceToken(undefined);
    setServers([]);
    setExpandedServers(new Set());
    setServerTools({});
    restoreExpandedRef.current = true;
    const previousServers = readCache<McpServer[]>(cacheKeys.SERVERS, cacheKeys);
    try {
      localStorage.removeItem(cacheKeys.SERVERS);
    } catch {
      console.warn('[MCP] Could not remove the obsolete server cache');
    }
    if (!isCodexMode) {
      const statuses = readCache<McpServerStatusInfo[]>(cacheKeys.STATUS, cacheKeys);
      if (Array.isArray(statuses)) {
        const terminal = getTerminalStatusNames(statuses);
        terminalStatusNamesRef.current = terminal;
        if (Array.isArray(previousServers)) clearToolsForTerminalStatuses(previousServers, terminal);
        setServerStatus(new Map(statuses.map(status => [status.name, status])));
      }
    }
    loadServers();
    loadServerStatus();

    return () => {
      clearRefreshTimers();
    };
  }, [cacheKeys, isCodexMode, loadServers, loadServerStatus, t, onLog, clearToolsForTerminalStatuses, setExpandedServers, setServers]);

  // Register server list update callback
  useEffect(() => {
    const handleServerListUpdate = (jsonStr: string, token?: string) => {
      try {
        const rows: McpServer[] = JSON.parse(jsonStr);
        const serverList = rows.map(row => row.name !== undefined && typeof row.name !== 'string'
          ? { ...row, name: row.id } : row);
        setSourceToken(token ?? serverList[0]?.sourceToken);
        setServers(serverList);
        clearToolsForTerminalStatuses(serverList, terminalStatusNamesRef.current);
        setLoading(false);
        const restoreExpanded = restoreExpandedRef.current;
        restoreExpandedRef.current = false;
        if (restoreExpanded && !expandedServersRef.current.size && !refreshExpandedToolsRef.current) {
          const lastId = readLastServerId(cacheKeys.LAST_SERVER_ID);
          const expanded = serverList.find(server => server.id === lastId);
          if (expanded && isServerEnabled(expanded, isCodexMode)) {
            setExpandedServers(new Set([expanded.id]));
            loadServerTools(expanded);
          }
        }
        onLog(t('mcp.logs.loadedServersSuccess', { count: serverList.length }), 'success');
        if (refreshExpandedToolsRef.current) {
          refreshExpandedToolsRef.current = false;
          const expanded = serverList.find(server => expandedServersRef.current.has(server.id));
          if (expanded && isServerEnabled(expanded, isCodexMode)) loadServerTools(expanded, true);
        }
      } catch (error) {
        refreshExpandedToolsRef.current = false;
        console.error('[McpSettings] Failed to parse servers:', error);
        setLoading(false);
        onLog(t('mcp.logs.loadedServersFailed', { error: String(error) }), 'error');
      }
    };

    const handleServerStatusUpdate = (jsonStr: string) => {
      try {
        const statusList: McpServerStatusInfo[] = JSON.parse(jsonStr);
        const statusMap = new Map<string, McpServerStatusInfo>();
        statusList.forEach((status) => {
          statusMap.set(status.name, status);
        });
        setServerStatus(statusMap);
        const terminalStatusNames = getTerminalStatusNames(statusList);
        terminalStatusNamesRef.current = terminalStatusNames;
        clearToolsForTerminalStatuses(serversRef.current, terminalStatusNames);
        setStatusLoading(false);
        // Persist status to cache
        writeCache(cacheKeys.STATUS, statusList);

        const statusCount = {
          connected: statusList.filter(s => s.status === 'connected').length,
          failed: statusList.filter(s => s.status === 'failed').length,
          pending: statusList.filter(s => s.status === 'pending').length,
          needsAuth: statusList.filter(s => s.status === 'needs-auth').length
        };

        onLog(
          t('mcp.logs.statusUpdateComplete', {
            total: statusList.length,
            connected: statusCount.connected,
            failed: statusCount.failed,
            pending: statusCount.pending,
            needsAuth: statusCount.needsAuth
          }),
          statusCount.failed > 0 ? 'warning' : 'success'
        );
      } catch (error) {
        console.error('[McpSettings] Failed to parse server status:', error);
        setStatusLoading(false);
        onLog(t('mcp.logs.loadedStatusFailed', { error: String(error) }), 'error');
      }
    };

    // Register callbacks
    if (isCodexMode) {
      window.updateCodexMcpServers = handleServerListUpdate;
      window.updateCodexMcpServerStatus = handleServerStatusUpdate;
    } else {
      window.updateMcpServers = handleServerListUpdate;
      window.updateMcpServerStatus = handleServerStatusUpdate;
    }

    return () => {
      if (isCodexMode) {
        window.updateCodexMcpServers = undefined;
        window.updateCodexMcpServerStatus = undefined;
      } else {
        window.updateMcpServers = undefined;
        window.updateMcpServerStatus = undefined;
      }
    };
  }, [cacheKeys, isCodexMode, t, onLog, clearToolsForTerminalStatuses, setServers, setExpandedServers, loadServerTools]);

  return {
    // State
    servers,
    sourceToken,
    serverStatus,
    loading,
    statusLoading,
    serverTools,
    expandedServers,

    // State update functions
    setServers,
    setServerStatus,
    setServerTools,
    setExpandedServers,

    // Data loading functions
    loadServers,
    loadServerStatus,
    loadServerTools,
  };
}
