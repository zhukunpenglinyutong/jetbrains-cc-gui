import { normalizeSessionClaudeModelId, readCustomClaudeModelIds } from '../../utils/customClaudeModels';
import { getSessionClaudeModelCatalog } from '../../utils/sessionClaudeModelCatalog';
import {
  CLAUDE_MODELS,
  CODEX_MODELS,
  DEFAULT_CLAUDE_MODEL_ID,
  GEMINI_DEFAULT_MODEL_ID,
  GROK_DEFAULT_MODEL_ID,
  KIMI_DEFAULT_MODEL_ID,
  OMP_DEFAULT_MODEL_ID,
  MINIMAX_DEFAULT_MODEL_ID,
  ZCODE_DEFAULT_MODEL_ID,
  OPENCODE_DEFAULT_MODEL_ID,
  PI_DEFAULT_MODEL_ID,
  DSH_DEFAULT_MODEL_ID,
  DSH_PRESET_NONE,
  has1MContextSuffix,
  isValidDshPreset,
  isValidPermissionMode,
  normalizeClaudeModelId,
} from '../../components/ChatInputBox/types';
import type { CodexFastMode, PermissionMode, ReasoningEffort } from '../../components/ChatInputBox/types';
import { isCliOnlyProvider, normalizeCliPermissionMode, OMP_ROLE_MODEL_IDS } from './cliProviders';
import {
  migrateCodexSettingsSnapshot,
  type CodexApprovalPreset,
  type CodexCollaborationMode,
  type CodexSandboxSelection,
  type CodexSandboxSource,
  type CodexSettingsSnapshot,
  type ProviderModelSelection,
  type ProviderPermissionModes,
} from '../modelProviderStateHelpers';

const REASONING_VALUES = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const CODEX_FAST_MODE_VALUES = ['normal', 'fast'] as const;

const isReasoningEffort = (value: unknown): value is ReasoningEffort =>
  typeof value === 'string' && (REASONING_VALUES as readonly string[]).includes(value);

const isCodexFastMode = (value: unknown): value is CodexFastMode =>
  typeof value === 'string' && (CODEX_FAST_MODE_VALUES as readonly string[]).includes(value);

/**
 * OMP modes are dynamic model roles (designer, vision, …) beyond the static
 * VALID_PERMISSION_MODE_IDS whitelist, so restore accepts any well-formed
 * role id rather than only the static set.
 */
const OMP_MODE_ID_PATTERN = /^[a-zA-Z][\w-]{0,31}$/;
const isRestorableOmpMode = (value: unknown): value is PermissionMode =>
  typeof value === 'string' && OMP_MODE_ID_PATTERN.test(value);

// Older sessions stored autoEdit, but the canonical UI/backend value is acceptEdits.
const normalizeRestoredPermissionMode = (value: unknown): PermissionMode | null => {
  const candidate = value === 'autoEdit' ? 'acceptEdits' : value;
  return typeof candidate === 'string' && isValidPermissionMode(candidate) ? candidate : null;
};

/** Claude's native postures — the claude slot's restore whitelist. */
const CLAUDE_PERMISSION_MODE_IDS: ReadonlySet<string> = new Set([
  'default', 'plan', 'acceptEdits', 'auto', 'bypassPermissions',
]);

export interface ModelStateSetters {
  // Cross-slice load setters (run once on mount)
  setCurrentProvider: (value: string) => void;
  setSelectedClaudeModel: (value: string) => void;
  setSelectedCodexModel: (value: string) => void;
  setClaudePermissionMode: (value: PermissionMode) => void;
  setCodexPermissionMode: (value: PermissionMode) => void;
  setSelectedGrokModel: (value: string) => void;
  setSelectedKimiModel: (value: string) => void;
  setSelectedMiniMaxModel: (value: string) => void;
  setSelectedZcodeModel: (value: string) => void;
  setSelectedOpenCodeModel: (value: string) => void;
  setSelectedPiModel: (value: string) => void;
  setSelectedOmpModel: (value: string) => void;
  setSelectedDshModel: (value: string) => void;
  setSelectedGeminiModel: (value: string) => void;
  setGrokPermissionMode: (value: PermissionMode) => void;
  setKimiPermissionMode: (value: PermissionMode) => void;
  setMiniMaxPermissionMode: (value: PermissionMode) => void;
  setZcodePermissionMode: (value: PermissionMode) => void;
  setOpenCodePermissionMode: (value: PermissionMode) => void;
  setPiPermissionMode: (value: PermissionMode) => void;
  setOmpPermissionMode: (value: PermissionMode) => void;
  setDshPermissionMode: (value: PermissionMode) => void;
  setGeminiPermissionMode: (value: PermissionMode) => void;
  setPermissionMode: (value: PermissionMode) => void;
  setLongContextEnabled: (value: boolean) => void;
  setReasoningEffort: (value: ReasoningEffort) => void;
  setClaudeUltracode?: (value: boolean) => void;
  setGeminiSandbox?: (value: boolean) => void;
  setCodexFastMode: (value: CodexFastMode) => void;
  setDshPreset: (value: string) => void;
  setCodexCollaborationMode?: (value: CodexCollaborationMode) => void;
  setCodexApprovalPreset?: (value: CodexApprovalPreset) => void;
  setCodexSandboxSelection?: (value: CodexSandboxSelection) => void;
  setCodexSandboxSource?: (value: CodexSandboxSource) => void;
}

type Provider = keyof ProviderModelSelection;
type Snapshot = Record<string, unknown>;

export interface RestoredModelState {
  provider: Provider;
  models: ProviderModelSelection;
  longContextEnabled: boolean;
  codexSettings: CodexSettingsSnapshot;
  codexFastMode: CodexFastMode;
  geminiSandbox?: boolean;
  dshPreset: string;
}

function isProvider(value: unknown): value is Provider {
  return typeof value === 'string' && (value === 'claude' || value === 'codex' || isCliOnlyProvider(value));
}

function restoredPermissionModes(state: Snapshot): ProviderPermissionModes {
  // A provider-specific mode (smol/slow/sandbox) must not ride Claude turns.
  const claude = normalizeRestoredPermissionMode(state.claudePermissionMode) ?? 'default';
  const cli = (provider: Provider, value: unknown) => {
    const mode = normalizeRestoredPermissionMode(value);
    return mode ? normalizeCliPermissionMode(mode, provider) : 'default';
  };
  const omp = state.ompPermissionMode;
  const gemini = state.geminiPermissionMode;
  return {
    claude: CLAUDE_PERMISSION_MODE_IDS.has(claude) ? claude : 'default',
    codex: normalizeRestoredPermissionMode(state.codexPermissionMode) ?? 'default',
    grok: cli('grok', state.grokPermissionMode),
    kimi: cli('kimi', state.kimiPermissionMode),
    minimax: cli('minimax', state.miniMaxPermissionMode),
    zcode: cli('zcode', state.zcodePermissionMode),
    opencode: cli('opencode', state.openCodePermissionMode),
    pi: cli('pi', state.piPermissionMode),
    omp: isRestorableOmpMode(omp) ? normalizeCliPermissionMode(omp, 'omp') : 'default',
    dsh: cli('dsh', state.dshPermissionMode),
    gemini: typeof gemini === 'string' && isValidPermissionMode(gemini)
      ? normalizeCliPermissionMode(gemini, 'gemini')
      : 'default',
  };
}

function restoreClaudeModel(value: unknown): string | undefined {
  const customIds = readCustomClaudeModelIds();
  const catalog = getSessionClaudeModelCatalog();
  // A malformed nonempty id aborts hydration as it did in the suffix parser.
  if (value && typeof value !== 'string') throw new TypeError('Invalid stored Claude model');
  const normalized = normalizeSessionClaudeModelId(typeof value === 'string' ? value : '', catalog, customIds);
  // Validate old built-in preferences without discarding a possible supplier id.
  const builtIn = normalizeClaudeModelId(normalized);
  if (normalized.startsWith('ccs-claude-') || CLAUDE_MODELS.some(m => m.id === builtIn)
    || customIds.has(normalized) || catalog?.models.some(m => m.id === normalized)) {
    return normalized;
  }
}

function restoreGrokModel(id: string): string {
  // Migrate stale sentinel / legacy ids saved by older versions — mirrors
  // normalizeGrokModelId in ai-bridge/services/grok/grok-utils.js.
  const sentinel = ['grok', 'default', '(default)', 'grok-4.5'].includes(id.trim().toLowerCase());
  return sentinel ? GROK_DEFAULT_MODEL_ID : id;
}

function restoreModels(
  state: Snapshot | undefined,
  provider: Provider,
  tabModel: string,
  setters: ModelStateSetters,
): ProviderModelSelection {
  const models: ProviderModelSelection = {
    claude: DEFAULT_CLAUDE_MODEL_ID,
    codex: CODEX_MODELS[0].id,
    grok: GROK_DEFAULT_MODEL_ID,
    kimi: KIMI_DEFAULT_MODEL_ID,
    minimax: MINIMAX_DEFAULT_MODEL_ID,
    zcode: ZCODE_DEFAULT_MODEL_ID,
    opencode: OPENCODE_DEFAULT_MODEL_ID,
    pi: PI_DEFAULT_MODEL_ID,
    omp: OMP_DEFAULT_MODEL_ID,
    dsh: DSH_DEFAULT_MODEL_ID,
    gemini: GEMINI_DEFAULT_MODEL_ID,
  };

  // Both saved preferences and per-tab HTML use the same validation.
  if (state !== undefined || (provider === 'claude' && tabModel)) {
    const candidate = provider === 'claude' && tabModel ? tabModel : state?.claudeModel;
    const id = restoreClaudeModel(candidate);
    if (id !== undefined) {
      models.claude = id;
      setters.setSelectedClaudeModel(id);
    }
  }

  // Codex (config.toml and model_catalog_json) and CLI catalogs are dynamic.
  // Keep nonblank ids verbatim until the live catalog corrects a stale choice.
  const apply = (slot: Provider, saved: unknown, set: (id: string) => void) => {
    const id = provider === slot && tabModel ? tabModel : saved;
    if (typeof id !== 'string' || !id.trim()) return;
    models[slot] = slot === 'grok' ? restoreGrokModel(id) : id;
    set(models[slot]);
  };
  apply('codex', state?.codexModel, setters.setSelectedCodexModel);
  apply('grok', state?.grokModel, setters.setSelectedGrokModel);
  apply('kimi', state?.kimiModel, setters.setSelectedKimiModel);
  apply('minimax', state?.miniMaxModel, setters.setSelectedMiniMaxModel);
  apply('zcode', state?.zcodeModel, setters.setSelectedZcodeModel);
  apply('opencode', state?.openCodeModel, setters.setSelectedOpenCodeModel);
  apply('pi', state?.piModel, setters.setSelectedPiModel);
  apply('omp', state?.ompModel, setters.setSelectedOmpModel);
  apply('dsh', state?.dshModel, setters.setSelectedDshModel);
  apply('gemini', state?.geminiModel, setters.setSelectedGeminiModel);
  return models;
}

function applyCodexSettings(settings: CodexSettingsSnapshot, setters: ModelStateSetters) {
  setters.setCodexCollaborationMode?.(settings.collaborationMode);
  setters.setCodexApprovalPreset?.(settings.approvalPreset);
  setters.setCodexSandboxSelection?.(settings.sandboxSelection);
  setters.setCodexSandboxSource?.(settings.sandboxSource);
}

function restorePreferences(state: Snapshot, setters: ModelStateSetters) {
  let longContextEnabled = true;
  let codexFastMode: CodexFastMode = 'normal';
  let dshPreset = DSH_PRESET_NONE;
  // Migrate legacy Gemini "sandbox" mode unless the separate toggle was saved.
  let geminiSandbox = state.geminiPermissionMode === 'sandbox' ? true : undefined;

  if (typeof state.longContextEnabled === 'boolean') {
    longContextEnabled = state.longContextEnabled;
    setters.setLongContextEnabled(longContextEnabled);
  }
  if (isReasoningEffort(state.reasoningEffort)) {
    setters.setReasoningEffort(state.reasoningEffort);
  }
  if (typeof state.claudeUltracode === 'boolean') {
    setters.setClaudeUltracode?.(state.claudeUltracode);
  }
  if (typeof state.geminiSandbox === 'boolean') {
    geminiSandbox = state.geminiSandbox;
  }
  if (isCodexFastMode(state.codexFastMode)) {
    codexFastMode = state.codexFastMode;
    setters.setCodexFastMode(codexFastMode);
  }
  if (isValidDshPreset(state.dshPreset)) {
    dshPreset = state.dshPreset;
    setters.setDshPreset(dshPreset);
  }
  return { longContextEnabled, codexFastMode, dshPreset, geminiSandbox };
}

function applyTabPreferences(geminiSandbox: boolean | undefined, setters: ModelStateSetters) {
  // A new Java tab has null effort and inherits the last-used preference.
  if (isReasoningEffort(window.__INITIAL_TAB_REASONING_EFFORT__)) {
    setters.setReasoningEffort(window.__INITIAL_TAB_REASONING_EFFORT__);
  }
  if (typeof window.__INITIAL_TAB_CLAUDE_ULTRACODE__ === 'boolean') {
    setters.setClaudeUltracode?.(window.__INITIAL_TAB_CLAUDE_ULTRACODE__);
  }
  const tabGeminiSandbox = window.__INITIAL_TAB_GEMINI_SANDBOX__ ?? geminiSandbox;
  if (typeof tabGeminiSandbox === 'boolean') {
    setters.setGeminiSandbox?.(tabGeminiSandbox);
  }
}

function applyPermissionModes(provider: Provider, modes: ProviderPermissionModes, setters: ModelStateSetters) {
  setters.setClaudePermissionMode(modes.claude);
  setters.setCodexPermissionMode(modes.codex);
  setters.setGrokPermissionMode(modes.grok);
  setters.setKimiPermissionMode(modes.kimi);
  setters.setMiniMaxPermissionMode(modes.minimax);
  setters.setZcodePermissionMode(modes.zcode);
  setters.setOpenCodePermissionMode(modes.opencode);
  setters.setPiPermissionMode(modes.pi);
  setters.setOmpPermissionMode(modes.omp);
  setters.setDshPermissionMode(modes.dsh);
  setters.setGeminiPermissionMode(modes.gemini);
  setters.setPermissionMode(modes[provider]);
}

export function restoreModelState(saved: string | null, setters: ModelStateSetters): RestoredModelState {
  // Per-tab restore (#1353): Java injects the saved provider/model before React
  // boots. Only those fields override localStorage shared by all JCEF tabs.
  const tabProvider = typeof window.__INITIAL_TAB_PROVIDER__ === 'string'
    ? window.__INITIAL_TAB_PROVIDER__.trim()
    : '';
  const tabModel = typeof window.__INITIAL_TAB_MODEL__ === 'string'
    ? window.__INITIAL_TAB_MODEL__.trim()
    : '';
  const state: Snapshot = saved ? JSON.parse(saved) : {};
  const codexSettings = migrateCodexSettingsSnapshot(state);
  if (saved) applyCodexSettings(codexSettings, setters);

  const candidate = isProvider(tabProvider) ? tabProvider : state.provider;
  let provider: Provider = 'claude';
  if (isProvider(candidate)) {
    provider = candidate;
    setters.setCurrentProvider(provider);
  }
  const modes = restoredPermissionModes(state);
  const preferences = restorePreferences(state, setters);
  const models = restoreModels(
    saved ? state : undefined,
    provider,
    saved || isProvider(tabProvider) ? tabModel : '',
    setters,
  );
  if (!saved && isProvider(tabProvider)) {
    // A fresh tab applies its own selection before seeding Codex defaults.
    applyCodexSettings(codexSettings, setters);
  }

  if (provider === 'claude' && has1MContextSuffix(tabModel)) {
    preferences.longContextEnabled = true;
    setters.setLongContextEnabled(true);
  }
  applyTabPreferences(preferences.geminiSandbox, setters);

  // Reconcile pairs saved before OMP unified model and mode. Only static roles
  // existed then. A stale { model: 'auto', mode: 'smol' } restores as 'smol'.
  if (OMP_ROLE_MODEL_IDS.has(models.omp)) {
    modes.omp = models.omp;
  } else if (OMP_ROLE_MODEL_IDS.has(modes.omp) && models.omp === OMP_DEFAULT_MODEL_ID) {
    models.omp = modes.omp;
    setters.setSelectedOmpModel(models.omp);
  }

  applyPermissionModes(provider, modes, setters);
  return { provider, models, codexSettings, ...preferences };
}
