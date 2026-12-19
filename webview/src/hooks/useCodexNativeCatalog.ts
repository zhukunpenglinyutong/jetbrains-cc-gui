import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as bridge from '../utils/bridge';
import { subscribeActiveCodexProvider } from '../utils/runtimeProviderCapabilities';

export interface CodexNativeCatalogState {
  models: Record<string, unknown>[];
  skills: Record<string, unknown>[];
  mcpServers: Record<string, unknown>[];
  loading: boolean;
  error: string | null;
  skillRequestId?: string;
  refresh: () => string | undefined;
  reloadMcp: () => void;
  /**
   * Synchronous in-flight check. `loading` lags one commit behind `refresh()`,
   * so same-commit consumers (effect ordering) must read this instead.
   */
  hasPendingRequests: () => boolean;
}

interface NativeDataEnvelope {
  requestType?: string;
  data?: unknown;
  error?: string;
  requestId?: string;
  cwd?: string;
  nextCursor?: unknown;
}

function sendNativeBridge(event: string, payload: string): boolean {
  try {
    return dispatchNativeBridge(event, payload);
  } catch {
    return false;
  }
}

function dispatchNativeBridge(event: string, payload: string): boolean {
  const availableExports = Object.keys(bridge);
  if (availableExports.includes('sendBridgeEvent')) {
    return bridge.sendBridgeEvent(event, payload) !== false;
  }
  if (availableExports.includes('sendToJava')) {
    bridge.sendToJava(event, payload);
    return true;
  }
  if (typeof window.sendToJava === 'function') {
    window.sendToJava(`${event}:${payload}`);
    return true;
  }
  return false;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> =>
      Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    : [];
}

/** Reads model/skill/MCP catalogs through the authorized app-server channel. */
export function useCodexNativeCatalog(
  provider: string,
  cwd = '',
  enabled = true,
  catalog: 'all' | 'skills' | 'mcp' = 'all',
): CodexNativeCatalogState {
  const [models, setModels] = useState<Record<string, unknown>[]>([]);
  const [skills, setSkills] = useState<Record<string, unknown>[]>([]);
  const [mcpServers, setMcpServers] = useState<Record<string, unknown>[]>([]);
  const [loading, setLoading] = useState(false);
  const [skillRequestId, setSkillRequestId] = useState<string>();
  const workspace = useRef(cwd);
  const lastCompleteSkills = useRef<Record<string, unknown>[]>([]);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(new Map<string, { requestId: string; rows: Record<string, unknown>[];
    cursors: Set<unknown>; timeout: ReturnType<typeof setTimeout> }>());
  const clearPending = useCallback(() => {
    pendingRef.current.forEach(request => clearTimeout(request.timeout));
    pendingRef.current.clear();
  }, []);
  const requestCatalog = useCallback((type: string, forceReload = true) => {
    const requestId = `catalog-${crypto.randomUUID()}`;
    if (type === 'codex_native_list_skills') setSkillRequestId(requestId);
    const previous = pendingRef.current.get(type);
    if (previous) clearTimeout(previous.timeout);
    const timeout = setTimeout(() => {
      if (pendingRef.current.get(type)?.requestId !== requestId) return;
      pendingRef.current.delete(type);
      setLoading(pendingRef.current.size > 0);
      setError('Native Codex catalog request timed out; refresh to retry');
    }, 45_000);
    pendingRef.current.set(type, { requestId, rows: [], cursors: new Set(), timeout });
    if (!sendNativeBridge(type, JSON.stringify({ ...(workspace.current ? { cwd: workspace.current } : {}), requestId,
      ...(type === 'codex_native_list_skills' ? { params: { forceReload } } : {}) }))) {
      clearTimeout(timeout);
      pendingRef.current.delete(type);
      setLoading(pendingRef.current.size > 0);
      setError('Native Codex bridge is unavailable');
    }
    return requestId;
  }, []);

  const refreshCatalog = useCallback((forceReload = true) => {
    if (provider !== 'codex' || !enabled) return;
    setLoading(true);
    setError(null);
    clearPending();
    if (catalog === 'all') requestCatalog('codex_native_list_models');
    const skillsId = catalog !== 'mcp' ? requestCatalog('codex_native_list_skills', forceReload) : undefined;
    if (catalog !== 'skills') requestCatalog('codex_native_mcp_status');
    setLoading(pendingRef.current.size > 0);
    return skillsId;
  }, [catalog, clearPending, enabled, provider, requestCatalog]);

  const refresh = useCallback(() => refreshCatalog(), [refreshCatalog]);

  const reloadMcp = useCallback(() => {
    if (provider !== 'codex' || !enabled) return;
    setLoading(true);
    requestCatalog('codex_native_mcp_reload');
  }, [enabled, provider, requestCatalog]);

  useEffect(() => {
    workspace.current = cwd;
    lastCompleteSkills.current = [];
    setError(null);
    setSkillRequestId(undefined);
    setModels((previous) => previous.length ? [] : previous);
    setSkills((previous) => previous.length ? [] : previous);
    setMcpServers((previous) => previous.length ? [] : previous);
    setLoading(false);
    if (provider !== 'codex' || !enabled) return;
    let live = true;
    const onData = (event: Event) => {
      const envelope = (event as CustomEvent<NativeDataEnvelope>).detail;
      if (!envelope?.requestType) return;
      const pending = pendingRef.current.get(envelope.requestType);
      if (!pending || pending.requestId !== envelope.requestId
          || (workspace.current && envelope.cwd && workspace.current !== envelope.cwd)) return;
      let failed = Boolean(envelope.error);
      if (envelope.error) setError(envelope.error);
      const rows = records(envelope.data);
      if (envelope.requestType === 'codex_native_list_skills') {
        if (!Array.isArray(envelope.data)) {
          failed = true;
          if (!envelope.error) setError('Missing native skill catalog');
        }
        const errors = rows.flatMap((row) => records(row.errors)).map((entry) => entry.message).filter(Boolean);
        if (errors.length) {
          setError(errors.join('\n'));
        }
      }
      pending.rows.push(...(envelope.requestType === 'codex_native_list_skills'
        ? rows.flatMap((entry) => Array.isArray(entry.skills) ? records(entry.skills) : [entry]) : rows));
      if (!failed && envelope.nextCursor != null) {
        failed = true;
        if (pending.cursors.has(envelope.nextCursor)) {
          setError('Native catalog repeated its pagination cursor');
        } else if (pending.cursors.size >= 100) {
          setError('Native catalog exceeded its pagination limit');
        } else {
          pending.cursors.add(envelope.nextCursor);
          if (sendNativeBridge(envelope.requestType, JSON.stringify({ ...(workspace.current ? { cwd: workspace.current } : {}),
            requestId: pending.requestId, params: { cursor: envelope.nextCursor } }))) return;
          setError('Native Codex bridge is unavailable');
        }
      }
      pendingRef.current.delete(envelope.requestType);
      clearTimeout(pending.timeout);
      if (envelope.requestType === 'codex_native_list_models') setModels(pending.rows);
      if (envelope.requestType === 'codex_native_list_skills') {
        const warnings = rows.some(row => records(row.errors).length > 0);
        if (!failed && !warnings) lastCompleteSkills.current = pending.rows;
        if (!failed && (!warnings || pending.rows.length)) setSkills(pending.rows);
        else if (!pending.rows.length) setSkills(current => current.length ? current : lastCompleteSkills.current);
      }
      if (envelope.requestType === 'codex_native_mcp_status') setMcpServers(pending.rows);
      setLoading(pendingRef.current.size > 0);
      if (envelope.requestType === 'codex_native_mcp_reload' && !envelope.error) refresh();
    };
    let refreshScheduled = false;
    let forceScheduled = false;
    const resetWorkspace = (next: string) => {
      clearPending();
      workspace.current = next;
      lastCompleteSkills.current = [];
      setSkills([]);
      setError(null);
      setSkillRequestId(undefined);
      if (catalog === 'skills') window.dispatchEvent(new Event('codex-skill-context-reset'));
    };
    const scheduleRefresh = (forceReload = true) => {
      forceScheduled ||= forceReload;
      if (refreshScheduled) return;
      refreshScheduled = true;
      queueMicrotask(() => {
        refreshScheduled = false;
        const force = forceScheduled;
        forceScheduled = false;
        if (live) refreshCatalog(force);
      });
    };
    const onWorkingDirectoryChanged = () => {
      resetWorkspace(cwd);
      scheduleRefresh();
    };
    const onRuntime = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; threadId?: string; rootThreadId?: string;
        payload?: { method?: string; cwd?: string; settings?: { cwd?: string } } }>).detail;
      // A forced list itself emits skills/changed. Do not replace its request or force another scan.
      if (detail?.payload?.method === 'skills/changed' && catalog !== 'mcp'
          && !pendingRef.current.has('codex_native_list_skills')) scheduleRefresh(false);
      if (detail?.threadId && detail.threadId === detail.rootThreadId) {
        const nextCwd = detail.payload?.settings?.cwd ?? detail.payload?.cwd;
        if (nextCwd && nextCwd !== workspace.current) {
          resetWorkspace(nextCwd);
          scheduleRefresh();
        }
      }
    };
    window.addEventListener('codex-native-data', onData);
    window.addEventListener('codex-runtime-event', onRuntime);
    window.addEventListener('codex-working-directory-changed', onWorkingDirectoryChanged);
    const unsubscribeProvider = subscribeActiveCodexProvider(() => {
      resetWorkspace(workspace.current);
      refresh();
    });
    refresh();
    return () => {
      live = false;
      clearPending();
      unsubscribeProvider();
      window.removeEventListener('codex-native-data', onData);
      window.removeEventListener('codex-runtime-event', onRuntime);
      window.removeEventListener('codex-working-directory-changed', onWorkingDirectoryChanged);
    };
  }, [catalog, clearPending, cwd, enabled, provider, refresh, refreshCatalog]);

  const hasPendingRequests = useCallback(() => pendingRef.current.size > 0, []);

  return useMemo(() => ({ models, skills, mcpServers, loading, error, refresh, reloadMcp, hasPendingRequests, skillRequestId }), [
    error, loading, mcpServers, models, refresh, reloadMcp, skills, hasPendingRequests, skillRequestId,
  ]);
}
