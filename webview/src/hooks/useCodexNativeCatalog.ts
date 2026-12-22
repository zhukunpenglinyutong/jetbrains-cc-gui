import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import i18n from '../i18n/config';
import * as bridge from '../utils/bridge';
import { subscribeActiveCodexProvider } from '../utils/runtimeProviderCapabilities';

export interface CodexNativeCatalogState {
  models: Record<string, unknown>[];
  skills: Record<string, unknown>[];
  mcpServers: Record<string, unknown>[];
  loading: boolean;
  error: string | null;
  skillRequestId?: string;
  hasSkillResult: boolean;
  applySkillChange: (path: string, enabled?: boolean) => void;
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
  cwdExplicit?: boolean;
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
  sessionId?: string | null,
  workspaceKey = sessionId,
): CodexNativeCatalogState {
  // The first SDK ID scopes notifications without replacing the anonymous chat's catalog.
  const isCurrentThread = useEffectEvent((threadId: string) => !sessionId || sessionId === threadId);
  const [models, setModels] = useState<Record<string, unknown>[]>([]);
  const [skills, setSkills] = useState<Record<string, unknown>[]>([]);
  const [mcpServers, setMcpServers] = useState<Record<string, unknown>[]>([]);
  const [loading, setLoading] = useState(false);
  const [skillRequestId, setSkillRequestId] = useState<string>();
  const [hasSkillResult, setHasSkillResult] = useState(false);
  const lastCompleteSkills = useRef<Record<string, unknown>[] | null>(null);
  const applySkillChange = useCallback((path: string, enabled?: boolean) => {
    const update = (rows: Record<string, unknown>[]) => enabled === undefined
      ? rows.filter(row => row.path !== path)
      : rows.map(row => row.path === path ? { ...row, enabled } : row);
    if (lastCompleteSkills.current) lastCompleteSkills.current = update(lastCompleteSkills.current);
    setSkills(update);
  }, []);
  const restoreSkills = useCallback(() => {
    if (lastCompleteSkills.current) setSkills(lastCompleteSkills.current);
  }, []);
  const [error, setError] = useState<string | null>(null);
  const pendingRef = useRef(new Map<string, { requestId: string; rows: Record<string, unknown>[];
    warnings: boolean; cursors: Set<unknown>; timeout: ReturnType<typeof setTimeout> }>());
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
      if (type === 'codex_native_list_skills') restoreSkills();
      setError('Native Codex catalog request timed out; refresh to retry');
    }, 45_000);
    pendingRef.current.set(type, { requestId, rows: [], warnings: false, cursors: new Set(), timeout });
    if (!sendNativeBridge(type, JSON.stringify({ ...(cwd ? { cwd } : {}), requestId,
      ...(type === 'codex_native_list_skills' ? { params: { forceReload } } : {}) }))) {
      clearTimeout(timeout);
      pendingRef.current.delete(type);
      setLoading(pendingRef.current.size > 0);
      if (type === 'codex_native_list_skills') restoreSkills();
      setError('Native Codex bridge is unavailable');
    }
    return requestId;
  }, [cwd, restoreSkills]);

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
    // For a session catalog the IDE owns the effective cwd, including explicit overrides.
    // Runtime notifications can invalidate a request, but cannot override its destination.
    let confirmedCwd = cwd;
    let explicitCwd = false;
    lastCompleteSkills.current = null;
    setHasSkillResult(false);
    setError(null);
    setSkillRequestId(undefined);
    setModels((previous) => previous.length ? [] : previous);
    setSkills((previous) => previous.length ? [] : previous);
    setMcpServers((previous) => previous.length ? [] : previous);
    setLoading(false);
    if (provider !== 'codex' || !enabled) return;
    let live = true;
    const invalidateSkills = () => {
      lastCompleteSkills.current = null;
      setHasSkillResult(false);
      setSkills([]);
      if (catalog === 'skills') window.dispatchEvent(new Event('codex-skill-context-reset'));
    };
    const onData = (event: Event) => {
      const envelope = (event as CustomEvent<NativeDataEnvelope>).detail;
      if (!envelope?.requestType) return;
      const pending = pendingRef.current.get(envelope.requestType);
      if (!pending || pending.requestId !== envelope.requestId
          || (cwd && envelope.cwd && cwd !== envelope.cwd)) return;
      let failed = Boolean(envelope.error);
      if (envelope.error) setError(envelope.error);
      const rows = records(envelope.data);
      if (envelope.requestType === 'codex_native_list_skills') {
        if (envelope.cwd && confirmedCwd && confirmedCwd !== envelope.cwd) {
          invalidateSkills();
          // Pages from different directories must never be concatenated.
          if (pending.cursors.size) {
            failed = true;
            setError(i18n.t('skills.missingCatalog'));
          }
        }
        if (envelope.cwd) confirmedCwd = envelope.cwd;
        if (envelope.cwdExplicit !== undefined) explicitCwd = envelope.cwdExplicit;
        if (!Array.isArray(envelope.data)) {
          failed = true;
          if (!envelope.error) setError(i18n.t('skills.missingCatalog'));
        }
        const errors = rows.flatMap(row => records(row.errors));
        if (errors.length) {
          pending.warnings = true;
          setError(errors.map(entry => entry.message).filter(Boolean).join('\n') || i18n.t('skills.operationError'));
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
          if (sendNativeBridge(envelope.requestType, JSON.stringify({ ...(cwd ? { cwd } : {}),
            requestId: pending.requestId, params: { cursor: envelope.nextCursor } }))) return;
          setError('Native Codex bridge is unavailable');
        }
      }
      pendingRef.current.delete(envelope.requestType);
      clearTimeout(pending.timeout);
      if (envelope.requestType === 'codex_native_list_models') setModels(pending.rows);
      if (envelope.requestType === 'codex_native_list_skills') {
        if (failed) {
          restoreSkills();
        } else {
          if (!pending.warnings) {
            lastCompleteSkills.current = pending.rows;
          } else if (lastCompleteSkills.current) {
            // Reconcile verified rows (including disables) without losing the complete fallback.
            const verified = new Map(pending.rows.filter(row => row.path).map(row => [row.path, row]));
            lastCompleteSkills.current = lastCompleteSkills.current.map(row => verified.get(row.path) ?? row);
          }
          setSkills(pending.rows);
          setHasSkillResult(true);
        }
      }
      if (envelope.requestType === 'codex_native_mcp_status') setMcpServers(pending.rows);
      setLoading(pendingRef.current.size > 0);
      if (envelope.requestType === 'codex_native_mcp_reload' && !envelope.error) refresh();
    };
    let refreshScheduled = false;
    let forceScheduled = false;
    const resetWorkspace = () => {
      clearPending();
      confirmedCwd = cwd;
      invalidateSkills();
      setError(null);
      setSkillRequestId(undefined);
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
    const onWorkingDirectoryChanged = (event?: Event) => {
      const savedCwd = (event as CustomEvent<string> | undefined)?.detail;
      if (savedCwd && savedCwd === confirmedCwd) {
        explicitCwd = true;
        clearPending();
      } else {
        resetWorkspace();
      }
      scheduleRefresh();
    };
    const onRuntime = (event: Event) => {
      const detail = (event as CustomEvent<{ kind?: string; threadId?: string; rootThreadId?: string;
        payload?: { method?: string; cwd?: string; settings?: { cwd?: string } } }>).detail;
      // A forced list itself emits skills/changed. Do not replace its request or force another scan.
      if (detail?.payload?.method === 'skills/changed' && catalog !== 'mcp'
          && !pendingRef.current.has('codex_native_list_skills')) scheduleRefresh(false);
      if (detail?.kind === 'runtimeReset') {
        resetWorkspace();
        scheduleRefresh();
        return;
      }
      if ((detail?.kind ?? detail?.payload?.method) !== 'thread/settings/updated'
          || !detail.threadId || detail.threadId !== detail.rootThreadId
          || !isCurrentThread(detail.threadId)) return;
      const nextCwd = detail.payload?.settings?.cwd ?? detail.payload?.cwd;
      if (!explicitCwd && nextCwd && nextCwd !== confirmedCwd) onWorkingDirectoryChanged();
    };
    window.addEventListener('codex-native-data', onData);
    window.addEventListener('codex-runtime-event', onRuntime);
    window.addEventListener('codex-working-directory-changed', onWorkingDirectoryChanged);
    const unsubscribeProvider = subscribeActiveCodexProvider(() => {
      resetWorkspace();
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
  }, [catalog, clearPending, cwd, enabled, provider, refresh, refreshCatalog, restoreSkills, workspaceKey]);

  const hasPendingRequests = useCallback(() => pendingRef.current.size > 0, []);

  return useMemo(() => ({ models, skills, mcpServers, loading, error, refresh, reloadMcp, hasPendingRequests, skillRequestId,
    hasSkillResult, applySkillChange }), [
    error, loading, mcpServers, models, refresh, reloadMcp, skills, hasPendingRequests, skillRequestId, hasSkillResult, applySkillChange,
  ]);
}
