import type { ModelInfo, PermissionMode } from '../../components/ChatInputBox/types';

/** Headless CLI providers that share Grok-style marker streaming (no npm SDK). */
export const CLI_ONLY_PROVIDERS = new Set(['grok', 'kimi', 'opencode', 'pi', 'omp', 'dsh', 'minimax', 'gemini', 'zcode', 'devin']);

export function isCliOnlyProvider(providerId: string | null | undefined): boolean {
  return !!providerId && CLI_ONLY_PROVIDERS.has(providerId);
}

/**
 * Static OMP model roles — used only to reconcile snapshots persisted before
 * roles became dynamic. The live role list comes from useOmpRoles() (dynamic
 * listModels roles, falling back to these same three when unloaded).
 */
export const OMP_ROLE_MODEL_IDS: ReadonlySet<string> = new Set(['smol', 'slow', 'plan']);

/**
 * Maps an omp model id to its mode: an id present in `roles` maps to the
 * same-named mode, everything else ('auto' or any catalog model) maps to
 * 'default'. Pass useOmpRoles() — it already falls back to the static
 * smol/slow/plan entries when no dynamic roles have loaded.
 */
export function ompModeForModelId(modelId: string, roles: ModelInfo[]): PermissionMode {
  return roles.some((role) => role.id === modelId) ? modelId : 'default';
}

/**
 * The permission modes the gemini CLI natively supports (its ModeSelect set).
 * `--sandbox` is an independent boolean toggle (not a permission mode), so
 * legacy `'sandbox'` values and omp-only role ids are coerced to default on
 * normalize passes.
 */
const GEMINI_MODE_IDS: ReadonlySet<string> = new Set([
  'default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions',
]);

/**
 * Plan mode and provider-native auto review are not exposed for headless CLI
 * providers, so they are coerced to default. The legacy autoEdit alias is
 * migrated to acceptEdits (or default for OMP), while OMP preserves model-role
 * ids (default / smol / slow / plan). Gemini and Devin natively support both
 * plan and auto. Devin's Code mode already accepts workspace edits.
 *
 * Legacy `'sandbox'` mode values are coerced to default for every provider now
 * that Gemini sandbox is an independent boolean toggle; persistence migrates
 * saved `{ geminiPermissionMode: 'sandbox' }` into `{ geminiSandbox: true }`.
 */
export function normalizeCliPermissionMode(mode: PermissionMode, provider?: string | null): PermissionMode {
  if (provider === 'omp') {
    return mode === 'auto' || mode === 'autoEdit' || mode === 'sandbox' ? 'default' : mode;
  }
  if (provider === 'gemini') {
    return GEMINI_MODE_IDS.has(mode) ? mode : 'default';
  }
  if (provider === 'devin') {
    return mode === 'plan' || mode === 'auto' || mode === 'bypassPermissions' ? mode : 'default';
  }
  if (mode === 'autoEdit') {
    return 'acceptEdits';
  }
  return mode === 'plan' || mode === 'auto' || mode === 'sandbox' ? 'default' : mode;
}
