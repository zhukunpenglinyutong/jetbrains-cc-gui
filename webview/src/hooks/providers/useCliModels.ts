import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { sendBridgeEvent } from '../../utils/bridge';
import { updateClaudeModelCapabilities } from '../../utils/claudeModelCapabilities';
import { failCodexReasoningCapabilities, getCodexReasoningCapabilities, subscribeCodexReasoningCapabilities,
  beginCodexReasoningCapabilitiesLoad, updateCodexReasoningCapabilities } from '../../utils/codexReasoningCapabilities';
import type { ModelInfo } from '../../components/ChatInputBox/types';
import {
  CODEX_MODELS,
  DSH_MODELS,
  GEMINI_MODELS,
  GROK_MODELS,
  KIMI_MODELS,
  MINIMAX_MODELS,
  OMP_MODELS,
  OMP_ROLE_MODELS,
  OPENCODE_MODELS,
  PI_MODELS,
  ZCODE_MODELS,
} from '../../components/ChatInputBox/types';
import { isCliOnlyProvider } from './cliProviders';
import { subscribeActiveCodexProvider, subscribeActiveProvider } from '../../utils/runtimeProviderCapabilities';
import { type ClaudeModelMapping, writeClaudeModelMapping } from '../../utils/claudeModelMapping';
import { getSessionClaudeModelCatalog, subscribeSessionClaudeModelCatalog } from '../../utils/sessionClaudeModelCatalog';

type CliModelsByProvider = Record<string, ModelInfo[]>;

/** Java may never answer get_cli_models — don't leave the spinner on forever. */
const CLI_MODELS_TIMEOUT_MS = 15_000;

/**
 * Module-level caches so switching away from chat (history/settings) and back
 * does not drop the catalog and re-trigger a spinner + auto-select reset.
 * ChatScreen unmounts on view change; these survive that remount.
 */
const modelsCache: CliModelsByProvider = {};
const defaultModelCache: Record<string, string> = {};
const catalogHasEntriesCache: Record<string, boolean> = {};
const replaceBuiltInsCache: Record<string, boolean> = {};
const errorsCache: Record<string, string> = {};

/**
 * Dynamic model roles from the listModels payload (`roles: [{id,label,description}]`,
 * description = resolved model selector). Empty until a payload with roles
 * arrives; omp consumers fall back to the static smol/slow/plan entries.
 */
const rolesCache: Record<string, ModelInfo[]> = {};
const rolesListeners = new Set<() => void>();
/** Stable empty snapshot — useSyncExternalStore requires cached references. */
const NO_ROLES: ModelInfo[] = [];

function notifyRolesListeners() {
  for (const listener of rolesListeners) listener();
}

function subscribeRoles(listener: () => void): () => void {
  rolesListeners.add(listener);
  return () => {
    rolesListeners.delete(listener);
  };
}

/** Test-only: clear module caches between cases. */
export function __resetCliModelsCacheForTests() {
  updateClaudeModelCapabilities([]);
  updateCodexReasoningCapabilities([], true);
  for (const key of Object.keys(modelsCache)) delete modelsCache[key];
  for (const key of Object.keys(defaultModelCache)) delete defaultModelCache[key];
  for (const key of Object.keys(catalogHasEntriesCache)) delete catalogHasEntriesCache[key];
  for (const key of Object.keys(replaceBuiltInsCache)) delete replaceBuiltInsCache[key];
  for (const key of Object.keys(errorsCache)) delete errorsCache[key];
  for (const key of Object.keys(rolesCache)) delete rolesCache[key];
}

function fallbackModels(providerId: string): ModelInfo[] {
  if (providerId === 'grok') return GROK_MODELS;
  if (providerId === 'kimi') return KIMI_MODELS;
  if (providerId === 'minimax') return MINIMAX_MODELS;
  if (providerId === 'zcode') return ZCODE_MODELS;
  if (providerId === 'opencode') return OPENCODE_MODELS;
  if (providerId === 'pi') return PI_MODELS;
  if (providerId === 'omp') return OMP_MODELS;
  if (providerId === 'dsh') return DSH_MODELS;
  if (providerId === 'codex') return CODEX_MODELS;
  // Gemini's only honest offline entry: the 'auto' sentinel (CLI default).
  // Fabricating families would present an invented catalog as real.
  if (providerId === 'gemini') return GEMINI_MODELS;
  return [];
}

/**
 * Providers whose model list is discovered dynamically via `get_cli_models`.
 * Claude reads settings.json modelPicker options, as published by cc-switch.
 * Codex uses app-server model/list; the other providers use get_cli_models.
 */
function supportsDynamicModels(providerId: string): boolean {
  if (providerId === 'codex' || providerId === 'claude') return true;
  // Gemini fetches its live catalog from `agy models` (zero tokens, local
  // listing) through the same channel; the backend answers an honest failure
  // payload when the CLI is unavailable.
  if (providerId === 'gemini') return true;
  return isCliOnlyProvider(providerId);
}

function normalizeModels(raw: unknown): ModelInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: ModelInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.label === 'string' && row.label.trim()
      ? row.label.trim()
      : id;
    const description = typeof row.description === 'string' ? row.description : undefined;
    const supportedReasoningEfforts = Array.isArray(row.supportedReasoningEfforts)
      ? row.supportedReasoningEfforts.filter((effort): effort is string => typeof effort === 'string')
      : undefined;
    const model: ModelInfo = { id, label };
    if (typeof row.supports1MContext === 'boolean') model.supports1MContext = row.supports1MContext;
    if (description !== undefined) model.description = description;
    if (supportedReasoningEfforts && supportedReasoningEfforts.length > 0) {
      model.supportedReasoningEfforts = supportedReasoningEfforts;
    }
    out.push(model);
  }
  return out;
}

/**
 * Loads model catalogs for headless CLI providers (Kimi / OpenCode) and Codex
 * via channel-manager `listModels`. Falls back to static defaults until loaded.
 */
export function useCliModels(currentProvider: string, scope: 'global' | 'session' = 'global') {
  const sessionCatalog = useSyncExternalStore(subscribeSessionClaudeModelCatalog, getSessionClaudeModelCatalog);
  const conversationClaude = scope === 'session' && currentProvider === 'claude';
  const codexCapabilities = useSyncExternalStore(subscribeCodexReasoningCapabilities, getCodexReasoningCapabilities);
  // Seed from module cache so history→chat remounts keep the last catalog.
  const [modelsByProvider, setModelsByProvider] = useState<CliModelsByProvider>(() => ({ ...modelsCache }));
  const [defaultModelByProvider, setDefaultModelByProvider] = useState<Record<string, string>>(
    () => ({ ...defaultModelCache }),
  );
  /** Whether the last payload for a provider carried real catalog entries (vs empty → fallback). */
  const [catalogHasEntriesByProvider, setCatalogHasEntriesByProvider] = useState<Record<string, boolean>>(
    () => ({ ...catalogHasEntriesCache }),
  );
  const [loadingProvider, setLoadingProvider] = useState<string | null>(null);
  const [replaceBuiltInsByProvider, setReplaceBuiltInsByProvider] = useState<Record<string, boolean>>(
    () => ({ ...replaceBuiltInsCache }),
  );
  const [errorByProvider, setErrorByProvider] = useState<Record<string, string>>(() => ({ ...errorsCache }));
  const pendingLoadRef = useRef<{ provider: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  const nativeRequestRef = useRef<{ id: string; rows: unknown[]; cursors: Set<unknown> } | null>(null);
  const codexBindingRef = useRef<{ token: string; supplierId?: string; deferred: boolean } | null>(null);

  const clearPendingLoad = useCallback(() => {
    if (pendingLoadRef.current) {
      clearTimeout(pendingLoadRef.current.timer);
      pendingLoadRef.current = null;
    }
  }, []);

  const beginLoad = useCallback((providerId: string, quiet = false) => {
    // Opening the picker during the previous supplier's live turn cannot
    // establish capabilities for the next supplier.
    if (providerId === 'codex' && codexBindingRef.current?.deferred) return;
    if (pendingLoadRef.current?.provider === 'codex' && providerId !== 'codex') {
      nativeRequestRef.current = null;
      failCodexReasoningCapabilities();
    }
    if (providerId === 'claude' && scope === 'session') {
      window.dispatchEvent(new Event('session-suppliers-refresh'));
      return;
    }
    clearPendingLoad();
    // A quiet refresh keeps the visible rows in place until the new catalog lands.
    if (!quiet) setLoadingProvider(providerId);
    delete errorsCache[providerId];
    setErrorByProvider((prev) => {
      if (!(providerId in prev)) return prev;
      const next = { ...prev };
      delete next[providerId];
      return next;
    });
    // Codex model metadata comes from the authorized app-server runtime. The
    // legacy channel-manager probe may read config/auth independently and is
    // therefore kept for the other CLI providers only.
    if (providerId === 'codex') {
      beginCodexReasoningCapabilitiesLoad();
      const requestId = `models-${crypto.randomUUID()}`;
      nativeRequestRef.current = { id: requestId, rows: [], cursors: new Set() };
      sendBridgeEvent('codex_native_list_models', JSON.stringify({ requestId }));
    } else {
      sendBridgeEvent('get_cli_models', providerId);
    }
    pendingLoadRef.current = {
      provider: providerId,
      timer: setTimeout(() => {
        pendingLoadRef.current = null;
        if (providerId === 'codex') {
          nativeRequestRef.current = null;
          // Keep the same last-known catalog the picker still displays after a
          // refresh timeout. Failed discovery cannot disprove a saved Ultra choice.
          failCodexReasoningCapabilities();
        }
        // No response arrived in time — fall back to the static catalog and
        // surface the failure so the user isn't staring at a bare fallback list.
        setLoadingProvider((current) => (current === providerId ? null : current));
        errorsCache[providerId] = 'timeout';
        setErrorByProvider((prev) => ({ ...prev, [providerId]: 'timeout' }));
      }, CLI_MODELS_TIMEOUT_MS),
    };
  }, [clearPendingLoad, scope]);

  useEffect(() => {
    const handler = (dataOrStr: string | { provider?: string; models?: unknown; roles?: unknown; success?: boolean; error?: string; defaultModel?: unknown; replaceBuiltInOptions?: unknown; modelMapping?: unknown }) => {
      let payload: { provider?: string; models?: unknown; roles?: unknown; success?: boolean; error?: string; defaultModel?: unknown; replaceBuiltInOptions?: unknown; modelMapping?: unknown } | null = null;
      if (typeof dataOrStr === 'string') {
        try {
          payload = JSON.parse(dataOrStr);
        } catch {
          return;
        }
      } else if (dataOrStr && typeof dataOrStr === 'object') {
        payload = dataOrStr;
      }
      if (!payload?.provider) return;
      const provider = payload.provider;
      if (provider === 'codex' && codexBindingRef.current?.deferred) return;
      if (provider === 'claude' && scope === 'session') return;
      if (provider === 'claude' && payload.success !== false
        && payload.modelMapping && typeof payload.modelMapping === 'object' && !Array.isArray(payload.modelMapping)) {
        const mapping: ClaudeModelMapping = {};
        const rawMapping = payload.modelMapping as Record<string, unknown>;
        for (const key of ['main', 'fable', 'haiku', 'sonnet', 'opus', 'fableName', 'haikuName', 'sonnetName', 'opusName', 'modelCapabilities']) {
          if (typeof rawMapping[key] === 'string' && (rawMapping[key] as string).trim()) {
            mapping[key] = (rawMapping[key] as string).trim();
          }
        }
        // Refresh even without modelPicker: route/direct mode changes update
        // settings.env and must replace the previous aggregation mapping.
        writeClaudeModelMapping(mapping);
      }
      const models = normalizeModels(payload.models);
      if (provider === 'claude') updateClaudeModelCapabilities(payload.success === false ? [] : models);
      if (provider === 'codex') {
        if (payload.success === false) failCodexReasoningCapabilities(true);
        else updateCodexReasoningCapabilities(models);
      }
      const replaceBuiltIns = provider === 'claude' && payload.success !== false && payload.replaceBuiltInOptions === true;
      replaceBuiltInsCache[provider] = replaceBuiltIns;
      setReplaceBuiltInsByProvider((prev) => ({ ...prev, [provider]: replaceBuiltIns }));
      const resolvedModels = models.length > 0 ? models : fallbackModels(provider);
      modelsCache[provider] = resolvedModels;
      catalogHasEntriesCache[provider] = models.length > 0;
      // Dynamic model roles (omp listModels ≥ roles support). Missing/invalid
      // roles → [] so consumers keep their static fallback.
      rolesCache[provider] = normalizeModels(payload.roles);
      notifyRolesListeners();
      setModelsByProvider((prev) => ({
        ...prev,
        [provider]: resolvedModels,
      }));
      setCatalogHasEntriesByProvider((prev) => ({ ...prev, [provider]: models.length > 0 }));
      const defaultModel = typeof payload.defaultModel === 'string' && payload.defaultModel.trim()
        ? payload.defaultModel.trim()
        : null;
      if (defaultModel) {
        defaultModelCache[provider] = defaultModel;
      } else {
        delete defaultModelCache[provider];
      }
      setDefaultModelByProvider((prev) => {
        const next = { ...prev };
        if (defaultModel) {
          next[provider] = defaultModel;
        } else {
          delete next[provider];
        }
        return next;
      });
      if (payload.success === false) {
        // Backend reported a failure (CLI missing, non-zero exit, …) — keep the
        // fallback list but remember the error so the dropdown can show it.
        const message = typeof payload.error === 'string' && payload.error.trim()
          ? payload.error.trim()
          : 'unknown error';
        errorsCache[provider] = message;
        setErrorByProvider((prev) => ({ ...prev, [provider]: message }));
      } else {
        delete errorsCache[provider];
        setErrorByProvider((prev) => {
          if (!(provider in prev)) return prev;
          const next = { ...prev };
          delete next[provider];
          return next;
        });
      }
      if (pendingLoadRef.current?.provider === provider) {
        clearPendingLoad();
      }
      setLoadingProvider((current) => (current === provider ? null : current));
    };

    window.setCliModels = handler;
    const nativeCatalogHandler = (event: Event) => {
      const detail = (event as CustomEvent<Record<string, unknown>>).detail;
      if (!detail || detail.requestType !== 'codex_native_list_models') return;
      const pending = nativeRequestRef.current;
      if (!pending || detail.requestId !== pending.id) return;
      const rows = Array.isArray(detail.data) ? detail.data : [];
      pending?.rows.push(...rows);
      if (pending && !detail.error && detail.nextCursor != null && !pending.cursors.has(detail.nextCursor)) {
        pending.cursors.add(detail.nextCursor);
        sendBridgeEvent('codex_native_list_models', JSON.stringify({ requestId: pending.id,
          params: { cursor: detail.nextCursor } }));
        return;
      }
      // A failed later page invalidates the whole catalog, including capability
      // rows from earlier pages. Picker and send guards must use the same fallback.
      const data = detail.error ? [] : pending?.rows ?? rows;
      nativeRequestRef.current = null;
      window.setCliModels?.(JSON.stringify({
        provider: 'codex',
        success: !detail.error,
        error: typeof detail.error === 'string' ? detail.error : undefined,
        models: data.filter((item) => !(item && typeof item === 'object'
          && ((item as Record<string, unknown>).hidden === true || (item as Record<string, unknown>).isHidden === true))).map((item) => {
          const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
          const id = typeof row.model === 'string' ? row.model
            : typeof row.id === 'string' ? row.id
              : typeof row.slug === 'string' ? row.slug : '';
          const model: ModelInfo = {
            id,
            label: typeof row.displayName === 'string' ? row.displayName
              : typeof row.name === 'string' ? row.name : id,
          };
          if (typeof row.description === 'string') model.description = row.description;
          if (Array.isArray(row.supportedReasoningEfforts)) {
            const efforts = row.supportedReasoningEfforts.flatMap((effort) => {
              if (typeof effort === 'string') return [effort];
              const option = effort && typeof effort === 'object' ? effort as Record<string, unknown> : {};
              return typeof option.reasoningEffort === 'string' ? [option.reasoningEffort] : [];
            });
            if (efforts.length > 0) model.supportedReasoningEfforts = efforts;
          }
          return model;
        }),
      }));
    };
    window.addEventListener('codex-native-data', nativeCatalogHandler);
    return () => {
      if (window.setCliModels === handler) {
        delete window.setCliModels;
      }
      window.removeEventListener('codex-native-data', nativeCatalogHandler);
      if (pendingLoadRef.current?.provider === 'codex') failCodexReasoningCapabilities();
      clearPendingLoad();
    };
  }, [clearPendingLoad, scope]);

  useEffect(() => {
    if (!supportsDynamicModels(currentProvider)) return;
    if (conversationClaude) return;
    if (currentProvider in modelsByProvider) return;
    if (pendingLoadRef.current?.provider === currentProvider) return;

    beginLoad(currentProvider);
  }, [currentProvider, conversationClaude, modelsByProvider, beginLoad]);

  // A bound catalog follows this conversation, after its active turn has released the old supplier.
  useEffect(() => {
    if (scope !== 'session' || currentProvider !== 'codex') return;
    const onSnapshot = (event: Event) => {
      const detail = (event as CustomEvent<{
        provider?: string; supplierId?: string; activeSupplierId?: string; bindingToken?: string; busy?: boolean;
      }>).detail;
      if (detail?.provider !== 'codex' || !detail.bindingToken) return;
      const previous = codexBindingRef.current;
      const sameBinding = previous?.token === detail.bindingToken && previous.supplierId === detail.supplierId;
      const deferred = !!detail.busy && (previous?.deferred === true || (!!previous && !sameBinding)
        || (detail.activeSupplierId !== undefined && detail.activeSupplierId !== detail.supplierId));
      if ((detail.busy && !deferred) || (sameBinding && previous.deferred === deferred)) return;
      codexBindingRef.current = { token: detail.bindingToken, supplierId: detail.supplierId, deferred };
      nativeRequestRef.current = null;
      if (pendingLoadRef.current?.provider === 'codex') clearPendingLoad();
      // Another supplier's catalog cannot vouch for this one's efforts (e.g. Ultra).
      if (deferred || previous?.supplierId !== detail.supplierId) updateCodexReasoningCapabilities([], true);
      delete modelsCache.codex;
      delete defaultModelCache.codex;
      delete catalogHasEntriesCache.codex;
      setModelsByProvider(prev => { const next = { ...prev }; delete next.codex; return next; });
      setDefaultModelByProvider(prev => { const next = { ...prev }; delete next.codex; return next; });
      setCatalogHasEntriesByProvider(prev => { const next = { ...prev }; delete next.codex; return next; });
      if (deferred) setLoadingProvider(current => current === 'codex' ? null : current);
      else beginLoad('codex');
    };
    window.addEventListener('session-supplier-snapshot', onSnapshot);
    return () => window.removeEventListener('session-supplier-snapshot', onSnapshot);
  }, [currentProvider, scope, beginLoad, clearPendingLoad]);

  // Switching Claude providers changes settings.json, including cc-switch's
  // modelPicker. Invalidate even an empty catalog so routes cannot linger.
  useEffect(() => subscribeActiveProvider(() => {
    // Revoke old route capabilities before loading the new provider's catalog.
    if (scope !== 'session') updateClaudeModelCapabilities([]);
    delete modelsCache.claude;
    delete defaultModelCache.claude;
    delete catalogHasEntriesCache.claude;
    delete replaceBuiltInsCache.claude;
    setModelsByProvider((prev) => {
      const next = { ...prev };
      delete next.claude;
      return next;
    });
    setDefaultModelByProvider((prev) => ({ ...prev, claude: '' }));
    setCatalogHasEntriesByProvider((prev) => ({ ...prev, claude: false }));
    setReplaceBuiltInsByProvider((prev) => ({ ...prev, claude: false }));
    if (currentProvider === 'claude' && scope !== 'session') beginLoad('claude');
  }), [currentProvider, beginLoad, scope]);

  // cc-switch can rewrite the local picker while the IDE is in the background.
  useEffect(() => {
    if (currentProvider !== 'claude' || conversationClaude) return;
    const refresh = () => {
      if (pendingLoadRef.current?.provider !== 'claude') beginLoad('claude');
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [currentProvider, conversationClaude, beginLoad]);

  // Switching the active Codex provider rewrites ~/.codex/config.toml, so the
  // cached catalog no longer reflects what the CLI would serve. Drop the cache
  // and refetch when the chat is currently on codex.
  useEffect(() => {
    return subscribeActiveCodexProvider(() => {
      if (scope === 'session' && codexBindingRef.current?.supplierId !== '__codex_cli_login__') return;
      nativeRequestRef.current = null;
      updateCodexReasoningCapabilities([], true);
      delete modelsCache.codex;
      delete defaultModelCache.codex;
      delete catalogHasEntriesCache.codex;
      setModelsByProvider((prev) => {
        if (!('codex' in prev)) return prev;
        const next = { ...prev };
        delete next.codex;
        return next;
      });
      setDefaultModelByProvider((prev) => {
        if (!('codex' in prev)) return prev;
        const next = { ...prev };
        delete next.codex;
        return next;
      });
      setCatalogHasEntriesByProvider((prev) => {
        if (!('codex' in prev)) return prev;
        const next = { ...prev };
        delete next.codex;
        return next;
      });
      if (currentProvider === 'codex') {
        beginLoad('codex');
      }
    });
  }, [currentProvider, beginLoad, scope]);

  const refreshCliModels = useCallback((providerId: string, { quiet = false }: { quiet?: boolean } = {}) => {
    if (!supportsDynamicModels(providerId)) return;
    if (quiet && pendingLoadRef.current?.provider === providerId) return;
    beginLoad(providerId, quiet);
  }, [beginLoad]);

  const cliModels = modelsByProvider[currentProvider]?.length
    ? modelsByProvider[currentProvider]
    : fallbackModels(currentProvider);

  return {
    cliModels: conversationClaude ? sessionCatalog?.models ?? [] : cliModels,
    cliModelsLoading: !conversationClaude && loadingProvider === currentProvider,
    cliModelsError: conversationClaude ? null : errorByProvider[currentProvider] ?? null,
    cliDefaultModel: conversationClaude ? sessionCatalog?.defaultModel ?? null : defaultModelByProvider[currentProvider] ?? null,
    cliCatalogHasEntries: conversationClaude ? Boolean(sessionCatalog?.models.length) : catalogHasEntriesByProvider[currentProvider] ?? false,
    cliModelsReplaceBuiltIns: conversationClaude ? sessionCatalog?.replaceBuiltInOptions ?? false : replaceBuiltInsByProvider[currentProvider] ?? false,
    cliModelsLoaded: conversationClaude ? sessionCatalog !== null : currentProvider in modelsByProvider,
    cliReasoningCapabilitiesUnconfirmed: currentProvider === 'codex' && codexCapabilities.status !== 'ready',
    refreshCliModels,
    modelsByProvider,
  };
}

export type UseCliModelsReturn = ReturnType<typeof useCliModels>;

/**
 * Dynamic OMP model roles discovered via the listModels payload (roles arrive
 * through `window.setCliModels` regardless of which provider is active, so
 * this subscribes directly to the module-level roles cache).
 * Falls back to the static smol/slow/plan role entries until a payload with
 * roles arrives (CLI missing, old omp without roles support, fetch failure).
 */
export function useOmpRoles(): ModelInfo[] {
  const roles = useSyncExternalStore(subscribeRoles, () => rolesCache.omp ?? NO_ROLES);
  return roles.length > 0 ? roles : OMP_ROLE_MODELS;
}
