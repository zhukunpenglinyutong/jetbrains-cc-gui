/**
 * Dialog visibility state and server action handlers for the MCP settings panel
 */

import { useState, useCallback, useEffect, useRef } from 'react';
import type { McpServer, McpPreset } from '../../../types/mcp';
import { sendBridgeEvent } from '../../../utils/bridge';
import { copyToClipboard } from '../../../utils/copyUtils';
import type { ToastMessage } from '../../Toast';

export interface UseServerActionsOptions {
  messagePrefix: string;
  isCodexMode: boolean;
  addToast: (message: string, type?: ToastMessage['type']) => void;
  loadServers: () => void;
  closeDropdown: () => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

export function useServerActions({
  messagePrefix,
  isCodexMode,
  addToast,
  loadServers,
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
  const inFlight = useRef(new Map<string, Promise<boolean>>());
  const pending = useRef(new Map<string, (ok: boolean, syncFailed?: boolean, timedOut?: boolean) => void>());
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
        requests.get(result.requestId)?.(result.ok === true, result.syncPending);
      } catch { /* A malformed response is resolved by the timeout. */ }
    };
    window.onMcpMutationResult = receive;
    return () => {
      generation.current++;
      if (window.onMcpMutationResult === receive) delete window.onMcpMutationResult;
      requests.forEach(resolve => resolve(false));
    };
  }, [isCodexMode]);

  const mutate = useCallback((operation: 'add' | 'update' | 'delete' | 'retry', server: Pick<McpServer, 'id'> & Partial<McpServer>) => {
    const command = `${operation}_${messagePrefix}mcp_server`;
    const key = JSON.stringify([generation.current, command, server]);
    const existing = inFlight.current.get(key);
    if (existing) return existing;
    const result = new Promise<boolean>(resolve => {
      const requestId = crypto.randomUUID();
      const timer = window.setTimeout(() => {
        loadServers();
        pending.current.get(requestId)?.(false, undefined, true);
      }, 15000);
      const finish = (ok: boolean, syncFailed?: boolean, timedOut?: boolean) => {
        window.clearTimeout(timer);
        pending.current.delete(requestId);
        const label = operation === 'delete' ? 'mcp.deleted' : operation === 'add' ? 'mcp.added' : 'mcp.saved';
        if (syncFailed !== undefined) setSyncPending(syncFailed);
        if (timedOut) addToast(t('mcp.checkResult'), 'error');
        else if (!ok) addToast(`${t('toast.operationFailed')} ${server.id}`, 'error');
        else if (!isCodexMode && !syncFailed) addToast(`${t(label)} ${server.id}`, 'success');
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
      id: deletingServer.id, sourceScope: deletingServer.sourceScope, originalSpec: deletingServer.server,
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
    closeDropdown();
    generation.current++;
    setEditingServer(null);
    setShowServerDialog(true);
  }, [closeDropdown]);

  // Add server from marketplace
  const handleAddFromMarket = useCallback(() => {
    closeDropdown();
    setShowMarketplaceDialog(true);
  }, [closeDropdown]);

  // Import servers from a GitHub Copilot configuration
  const handleImportFromCopilot = useCallback(() => {
    closeDropdown();
    setShowImportDialog(true);
  }, [closeDropdown]);

  // Persist imported servers via the same save path as handleSaveServer
  const handleImportServers = useCallback(async (importedServers: McpServer[]) => {
    const batch = ++generation.current;
    for (const server of importedServers) {
      if (batch !== generation.current || !await mutate('add', server)) return;
    }
  }, [mutate]);

  // Save server
  const handleSaveServer = useCallback(async (server: McpServer) => {
    if (editingServer) {
      const shadowed = server.editShadowedGlobal && editingServer.shadowedGlobal;
      const edit = editingServer.sourceScope ? {
        oldId: editingServer.id,
        sourceScope: shadowed ? 'global' as const : editingServer.sourceScope,
        originalSpec: shadowed || editingServer.server,
        editShadowedGlobal: !!shadowed,
        originalEnabled: editingServer.enabled ?? true,
      } : {};
      const legacyEdit = !isCodexMode && !editingServer.sourceScope
        ? { oldId: editingServer.id, originalSpec: editingServer.server, originalEnabled: editingServer.enabled ?? true }
        : {};
      return mutate('update', {
        ...server,
        ...edit,
        ...legacyEdit,
        ...(isCodexMode ? { oldId: editingServer.id, originalConfig: editingServer } : {}),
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
    const { env, headers, ...safeFields } = server.server;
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
    retrySync: () => mutate('retry', { id: '' }),
    showServerDialog,
    setShowServerDialog,
    showPresetDialog,
    setShowPresetDialog,
    showMarketplaceDialog,
    setShowMarketplaceDialog,
    showImportDialog,
    setShowImportDialog,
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
