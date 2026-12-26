/**
 * Dialog visibility state and server action handlers for the MCP settings panel
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import type { McpServer, McpPreset } from '../../../types/mcp';
import { sendBridgeEvent } from '../../../utils/bridge';
import { copyToClipboard } from '../../../utils/copyUtils';
import type { ToastMessage } from '../../Toast';

export interface UseServerActionsOptions {
  sourceToken?: string;
  messagePrefix: string;
  isCodexMode: boolean;
  addToast: (message: string, type?: ToastMessage['type']) => void;
  loadServers: () => void;
  reloadNative?: () => void;
  closeDropdown: () => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export function useServerActions({
  sourceToken,
  messagePrefix,
  isCodexMode,
  addToast,
  loadServers,
  reloadNative,
  closeDropdown,
  t,
}: UseServerActionsOptions) {
  // Dialog state
  const [showServerDialog, setShowServerDialog] = useState(false);
  const [showPresetDialog, setShowPresetDialog] = useState(false);
  const [showMarketplaceDialog, setShowMarketplaceDialog] = useState(false);
  const [showImportDialog, setShowImportDialog] = useState(false);
  const [showHelpDialog, setShowHelpDialog] = useState(false);
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  const [showLogDialog, setShowLogDialog] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServer | null>(null);
  const [deletingServer, setDeletingServer] = useState<McpServer | null>(null);

  const [syncPending, setSyncPending] = useState(false);
  const generation = useRef(0);
  // The dialog can close while a write is in flight. Its provider may still need a refresh.
  const providerGeneration = useRef(0);
  const createSource = useRef<string | undefined>(undefined);
  const savedEdit = useRef<McpServer | null>(null);
  const inFlight = useRef(new Map<string, Promise<boolean>>());
  const pending = useRef(new Map<string, (ok: boolean, syncFailed?: boolean, timedOut?: boolean, revision?: string) => void>());
  useEffect(() => {
    setSyncPending(false);
    const requests = pending.current;
    const receive = (json: string) => {
      try {
        const result = JSON.parse(json);
        if (!isCodexMode && !result.requestId && typeof result.syncPending === 'boolean') {
          setSyncPending(result.syncPending);
          return;
        }
        requests.get(result.requestId)?.(result.ok === true, result.syncPending, false, result.entryRevision);
      } catch { /* A malformed response is resolved by the timeout. */ }
    };
    window.onMcpMutationResult = receive;
    return () => {
      generation.current++;
      providerGeneration.current++;
      if (window.onMcpMutationResult === receive) delete window.onMcpMutationResult;
      requests.forEach(resolve => resolve(false));
    };
  }, [isCodexMode]);

  const mutate = useCallback((operation: 'add' | 'update' | 'delete' | 'retry' | 'toggle',
    server: Pick<McpServer, 'id'> & Partial<McpServer> & { deferRefresh?: boolean }, onSaved?: (revision?: string) => void) => {
    if (operation === 'add') server = { ...server, sourceToken: createSource.current };
    const command = `${operation}_${messagePrefix}mcp_server`;
    const key = JSON.stringify([generation.current, command, server]);
    const existing = inFlight.current.get(key);
    if (existing) return existing;
    const result = new Promise<boolean>(resolve => {
      const requestId = crypto.randomUUID();
      const timer = window.setTimeout(() => {
        if (!server.deferRefresh) loadServers();
        pending.current.get(requestId)?.(false, undefined, true);
      }, 15000);
      const finish = (ok: boolean, syncFailed?: boolean, timedOut?: boolean, revision?: string) => {
        window.clearTimeout(timer);
        pending.current.delete(requestId);
        if (ok) onSaved?.(revision);
        const label = operation === 'toggle' ? (server.enabled ? 'mcp.enabled' : 'mcp.disabled')
          : operation === 'delete' ? 'mcp.deleted' : operation === 'add' ? 'mcp.added' : 'mcp.saved';
        if (syncFailed !== undefined) setSyncPending(syncFailed);
        if (timedOut) addToast(t('mcp.checkResult'), 'error');
        else if (!ok) addToast(`${t('toast.operationFailed')} ${server.id}`, 'error');
        else if (!server.deferRefresh && !isCodexMode && !syncFailed) addToast(`${t(label)} ${server.id}`, 'success');
        resolve(ok);
      };
      pending.current.set(requestId, finish);
      if (!sendBridgeEvent(command, JSON.stringify({ ...server, requestId }))) finish(false);
    }).finally(() => inFlight.current.delete(key));
    inFlight.current.set(key, result);
    return result;
  }, [messagePrefix, isCodexMode, loadServers, t, addToast]);

  // Edit server
  const handleEdit = useCallback((server: McpServer) => {
    generation.current++;
    savedEdit.current = null;
    setEditingServer(server);
    setShowServerDialog(true);
  }, []);

  // Delete server
  const handleDelete = useCallback((server: McpServer) => {
    generation.current++;
    setDeletingServer(server);
    setShowConfirmDialog(true);
  }, []);

  // Confirm deletion
  const confirmDelete = useCallback(async () => {
    const operation = generation.current;
    if (deletingServer && !await mutate('delete', {
      id: deletingServer.id, sourceToken: deletingServer.sourceToken, sourceScope: deletingServer.sourceScope, originalSpec: deletingServer.server,
      ...(isCodexMode ? { originalConfig: deletingServer } : {}),
    })) return;
    if (generation.current !== operation) return;
    setShowConfirmDialog(false);
    setDeletingServer(null);
  }, [deletingServer, isCodexMode, mutate]);

  // Cancel deletion
  const cancelDelete = useCallback(() => {
    generation.current++;
    setShowConfirmDialog(false);
    setDeletingServer(null);
  }, []);

  // Add server manually
  const handleAddManual = useCallback(() => {
    createSource.current = sourceToken;
    closeDropdown();
    generation.current++;
    setEditingServer(null);
    setShowServerDialog(true);
  }, [closeDropdown, sourceToken]);

  // Add server from marketplace
  const handleAddFromMarket = useCallback(() => {
    createSource.current = sourceToken;
    closeDropdown();
    setShowMarketplaceDialog(true);
  }, [closeDropdown, sourceToken]);

  // Import servers from a GitHub Copilot configuration
  const handleImportFromCopilot = useCallback(() => {
    createSource.current = sourceToken;
    closeDropdown();
    setShowImportDialog(true);
  }, [closeDropdown, sourceToken]);

  // Persist imported servers via the same save path as handleSaveServer
  const handleImportServers = useCallback(async (importedServers: McpServer[]) => {
    const batch = ++generation.current;
    const provider = providerGeneration.current;
    let saved = 0;
    try {
      for (const server of importedServers) {
        if (batch !== generation.current || !await mutate('add', { ...server, deferRefresh: true })) break;
        saved++;
      }
      return saved;
    } finally {
      // Refresh a partially saved batch too, including ambiguous timeout results.
      if (provider === providerGeneration.current && importedServers.length) {
        loadServers();
        if (isCodexMode) reloadNative?.();
        if (batch === generation.current && saved === importedServers.length) {
          addToast(t('mcp.added') + ' ' + saved, 'success');
        }
      }
    }
  }, [mutate, loadServers, isCodexMode, reloadNative, addToast, t]);

  // Save server
  const handleSaveServer = useCallback(async (server: McpServer) => {
    if (editingServer) {
      const batch = generation.current;
      const original = savedEdit.current ?? editingServer;
      const shadowed = server.editShadowedGlobal && original.shadowedGlobal;
      return mutate('update', {
        ...server,
        oldId: original.id,
        sourceToken: editingServer.sourceToken,
        ...(isCodexMode ? { originalConfig: original } : {
          sourceScope: shadowed ? 'global' as const : original.sourceScope,
          originalSpec: shadowed || original.server,
          editShadowedGlobal: !!shadowed,
          originalEnabled: shadowed ? !original.globalDisabled : original.enabled ?? true,
        }),
      }, entryRevision => {
        // Keep the React prop stable so a late acknowledgement cannot reset the live text.
        if (generation.current === batch && original.id === server.id && !original.shadowedGlobal) {
          savedEdit.current = { ...server, sourceScope: original.sourceScope, sourceToken: original.sourceToken, entryRevision };
        }
      });
    }
    return mutate('add', server);
  }, [editingServer, isCodexMode, mutate]);

  // Select preset
  const handleSelectPreset = useCallback((preset: McpPreset) => {
    const server: McpServer = {
      id: preset.id,
      name: preset.name,
      description: preset.description,
      tags: preset.tags,
      server: { ...preset.server },
      apps: {
        claude: !isCodexMode,
        codex: isCodexMode,
        gemini: false,
      },
      homepage: preset.homepage,
      docs: preset.docs,
      enabled: true,
    };
    void mutate('add', server).then(ok => { if (ok) setShowPresetDialog(false); });
  }, [isCodexMode, mutate]);

  // Copy URL
  const handleCopyUrl = useCallback(async (url: string) => {
    const success = await copyToClipboard(url);
    if (success) {
      addToast(t('mcp.linkCopied'), 'success');
    } else {
      addToast(t('mcp.copyFailed'), 'error');
    }
  }, [addToast, t]);

  // Copy server config (redact sensitive values in env/headers)
  const handleCopyConfig = useCallback(async (server: McpServer) => {
    const { env, headers, http_headers, ...safeFields } = server.server;
    const serverConfig: Record<string, unknown> = { ...safeFields };
    if (env) {
      serverConfig.env = Object.fromEntries(
        Object.keys(env).map(k => [k, '***'])
      );
    }
    if (headers) {
      serverConfig.headers = Object.fromEntries(
        Object.keys(headers).map(k => [k, '***'])
      );
    }
    if (http_headers) {
      serverConfig.http_headers = Object.fromEntries(Object.keys(http_headers).map(k => [k, '***']));
    }
    const config = {
      mcpServers: {
        [server.id]: serverConfig,
      },
    };
    const jsonContent = JSON.stringify(config, null, 2);
    const success = await copyToClipboard(jsonContent);
    if (success) {
      addToast(t('mcp.configCopied'), 'success');
    } else {
      addToast(t('mcp.copyFailed'), 'error');
    }
  }, [addToast, t]);

  return {
    syncPending: syncPending && !isCodexMode,
    toggleClaude: (server: McpServer) => mutate('toggle', server),
    retrySync: () => mutate('retry', { id: '', sourceToken }),
    showServerDialog,
    setShowServerDialog,
    showPresetDialog,
    setShowPresetDialog: (open: boolean) => {
      if (open) createSource.current = sourceToken;
      setShowPresetDialog(open);
    },
    showMarketplaceDialog,
    setShowMarketplaceDialog,
    showImportDialog,
    setShowImportDialog: (open: boolean) => {
      if (!open) generation.current++;
      setShowImportDialog(open);
    },
    showHelpDialog,
    setShowHelpDialog,
    showConfirmDialog,
    showLogDialog,
    setShowLogDialog,
    editingServer,
    setEditingServer,
    deletingServer,
    handleEdit,
    handleDelete,
    confirmDelete,
    cancelDelete,
    handleAddManual,
    handleAddFromMarket,
    handleImportFromCopilot,
    handleImportServers,
    handleSaveServer,
    handleSelectPreset,
    handleCopyUrl,
    handleCopyConfig,
  };
}
