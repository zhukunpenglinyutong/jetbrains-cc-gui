import { useEffect } from 'react';
import { sendBridgeEvent } from '../../utils/bridge';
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
  DEVIN_DEFAULT_MODEL_ID,
  DSH_PRESET_NONE,
  isValidDshPreset,
  isValidPermissionMode,
  normalizeClaudeModelId,
  apply1MContextSuffix,
  strip1MContextSuffix,
} from '../../components/ChatInputBox/types';
import type { CodexFastMode, PermissionMode, ReasoningEffort } from '../../components/ChatInputBox/types';
import { isCliOnlyProvider, normalizeCliPermissionMode, OMP_ROLE_MODEL_IDS } from './cliProviders';
import {
  migrateCodexSettingsSnapshot,
  type CodexApprovalPreset,
  type CodexCollaborationMode,
  type CodexSandboxSelection,
  type CodexSandboxSource,
} from '../modelProviderStateHelpers';

const STORAGE_KEY = 'model-selection-state';
const REASONING_VALUES = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const CODEX_FAST_MODE_VALUES = ['normal', 'fast'] as const;

const getCustomModels = (key: string): { id: string }[] => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
};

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

export interface UseModelStatePersistenceOptions {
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
  setSelectedDevinModel?: (value: string) => void;
  setGrokPermissionMode: (value: PermissionMode) => void;
  setKimiPermissionMode: (value: PermissionMode) => void;
  setMiniMaxPermissionMode: (value: PermissionMode) => void;
  setZcodePermissionMode: (value: PermissionMode) => void;
  setOpenCodePermissionMode: (value: PermissionMode) => void;
  setPiPermissionMode: (value: PermissionMode) => void;
  setOmpPermissionMode: (value: PermissionMode) => void;
  setDshPermissionMode: (value: PermissionMode) => void;
  setGeminiPermissionMode: (value: PermissionMode) => void;
  setDevinPermissionMode?: (value: PermissionMode) => void;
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
  // Cross-slice save deps (re-saves on any change)
  currentProvider: string;
  selectedClaudeModel: string;
  selectedCodexModel: string;
  claudePermissionMode: PermissionMode;
  codexPermissionMode: PermissionMode;
  selectedGrokModel: string;
  selectedKimiModel: string;
  selectedMiniMaxModel: string;
  selectedZcodeModel: string;
  selectedOpenCodeModel: string;
  selectedPiModel: string;
  selectedOmpModel: string;
  selectedDshModel: string;
  selectedGeminiModel: string;
  selectedDevinModel?: string;
  grokPermissionMode: PermissionMode;
  kimiPermissionMode: PermissionMode;
  miniMaxPermissionMode: PermissionMode;
  zcodePermissionMode: PermissionMode;
  openCodePermissionMode: PermissionMode;
  piPermissionMode: PermissionMode;
  ompPermissionMode: PermissionMode;
  dshPermissionMode: PermissionMode;
  geminiPermissionMode: PermissionMode;
  devinPermissionMode?: PermissionMode;
  longContextEnabled: boolean;
  reasoningEffort: ReasoningEffort;
  claudeUltracode?: boolean;
  geminiSandbox?: boolean;
  codexFastMode: CodexFastMode;
  dshPreset: string;
  codexCollaborationMode?: CodexCollaborationMode;
  codexApprovalPreset?: CodexApprovalPreset;
  codexSandboxSelection?: CodexSandboxSelection;
  codexSandboxSource?: CodexSandboxSource;
}

/**
 * Two effects for persisting cross-slice provider/model state to localStorage:
 *  1. On mount: hydrate state from localStorage and sync the restored values
 *     to the backend (retrying until the JCEF bridge is ready).
 *  2. On change: re-save the snapshot to localStorage.
 *
 * Save uses `JSON.stringify` of the persisted keys; load applies
 * defensive validation (custom models lookup, permission mode allowlist,
 * reasoning effort allowlist) before invoking the slice setters.
 */
export function useModelStatePersistence(options: UseModelStatePersistenceOptions) {
  const {
    setCurrentProvider,
    setSelectedClaudeModel,
    setSelectedCodexModel,
    setClaudePermissionMode,
    setCodexPermissionMode,
    setSelectedGrokModel,
    setSelectedKimiModel,
    setSelectedMiniMaxModel,
    setSelectedZcodeModel,
    setSelectedOpenCodeModel,
    setSelectedPiModel,
    setSelectedOmpModel,
    setSelectedDshModel,
    setSelectedGeminiModel,
    setSelectedDevinModel,
    setGrokPermissionMode,
    setKimiPermissionMode,
    setMiniMaxPermissionMode,
    setZcodePermissionMode,
    setOpenCodePermissionMode,
    setPiPermissionMode,
    setOmpPermissionMode,
    setDshPermissionMode,
    setGeminiPermissionMode,
    setDevinPermissionMode,
    setPermissionMode,
    setLongContextEnabled,
    setReasoningEffort,
    setClaudeUltracode,
    setGeminiSandbox,
    setCodexFastMode,
    setDshPreset,
    setCodexCollaborationMode,
    setCodexApprovalPreset,
    setCodexSandboxSelection,
    setCodexSandboxSource,
    currentProvider,
    selectedClaudeModel,
    selectedCodexModel,
    claudePermissionMode,
    codexPermissionMode,
    selectedGrokModel,
    selectedKimiModel,
    selectedMiniMaxModel,
    selectedZcodeModel,
    selectedOpenCodeModel,
    selectedPiModel,
    selectedOmpModel,
    selectedDshModel,
    selectedGeminiModel,
    selectedDevinModel = DEVIN_DEFAULT_MODEL_ID,
    grokPermissionMode,
    kimiPermissionMode,
    miniMaxPermissionMode,
    zcodePermissionMode,
    openCodePermissionMode,
    piPermissionMode,
    ompPermissionMode,
    dshPermissionMode,
    geminiPermissionMode,
    devinPermissionMode = 'default',
    longContextEnabled,
    reasoningEffort,
    claudeUltracode = false,
    geminiSandbox = false,
    codexFastMode,
    dshPreset,
    codexCollaborationMode = 'default',
    codexApprovalPreset = 'request',
    codexSandboxSelection = 'workspace-write',
    codexSandboxSource = 'default',
  } = options;

  // Hydrate from localStorage and sync to backend (mount only).
  // Setters are stable; deps left empty to ensure single execution.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => {
    // Tracked so the boot sync retry loop cannot outlive the component: it used
    // to fire after teardown and touch `window` on a disposed page.
    let syncTimer: number | undefined;
    let syncCancelled = false;
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      // Per-tab restore (issue #1353): when the Java backend has loaded a saved
      // session for this specific tab, it injects __INITIAL_TAB_PROVIDER__ /
      // __INITIAL_TAB_MODEL__ into the HTML before React boots. Those values
      // win over the global localStorage snapshot, which is shared across every
      // tab in the JCEF process and would otherwise cause every CC tab on
      // restart to be set to whichever provider was last saved by ANY tab.
      const initialTabProvider = typeof window.__INITIAL_TAB_PROVIDER__ === 'string'
        ? window.__INITIAL_TAB_PROVIDER__.trim()
        : '';
      const initialTabModel = typeof window.__INITIAL_TAB_MODEL__ === 'string'
        ? window.__INITIAL_TAB_MODEL__.trim()
        : '';
      const hasBackendProvider = initialTabProvider === 'claude'
        || initialTabProvider === 'codex'
        || isCliOnlyProvider(initialTabProvider);
      const hasBackendModel = initialTabModel.length > 0;

      let restoredProvider = 'claude';
      let restoredClaudeModel = DEFAULT_CLAUDE_MODEL_ID;
      let restoredCodexModel = CODEX_MODELS[0].id;
      let restoredClaudePermissionMode: PermissionMode = 'default';
      let restoredCodexPermissionMode: PermissionMode = 'default';
      let restoredGrokModel = GROK_DEFAULT_MODEL_ID;
      let restoredKimiModel = KIMI_DEFAULT_MODEL_ID;
      let restoredMiniMaxModel = MINIMAX_DEFAULT_MODEL_ID;
      let restoredZcodeModel = ZCODE_DEFAULT_MODEL_ID;
      let restoredOpenCodeModel = OPENCODE_DEFAULT_MODEL_ID;
      let restoredPiModel = PI_DEFAULT_MODEL_ID;
      let restoredOmpModel = OMP_DEFAULT_MODEL_ID;
      let restoredDshModel = DSH_DEFAULT_MODEL_ID;
      let restoredGeminiModel = GEMINI_DEFAULT_MODEL_ID;
      let restoredDevinModel = DEVIN_DEFAULT_MODEL_ID;
      let restoredGrokPermissionMode: PermissionMode = 'default';
      let restoredKimiPermissionMode: PermissionMode = 'default';
      let restoredMiniMaxPermissionMode: PermissionMode = 'default';
      let restoredZcodePermissionMode: PermissionMode = 'default';
      let restoredOpenCodePermissionMode: PermissionMode = 'default';
      let restoredPiPermissionMode: PermissionMode = 'default';
      let restoredOmpPermissionMode: PermissionMode = 'default';
      let restoredDshPermissionMode: PermissionMode = 'default';
      let restoredGeminiPermissionMode: PermissionMode = 'default';
      let restoredGeminiSandbox: boolean | undefined;
      let restoredDevinPermissionMode: PermissionMode = 'default';
      let restoredLongContextEnabled = true;
      let restoredCodexFastMode: CodexFastMode = 'normal';
      let restoredDshPreset = DSH_PRESET_NONE;
      let restoredCodexSettings = migrateCodexSettingsSnapshot({});

      // Model validation helpers — close over the restored* lets so both
      // branches (saved localStorage / fresh backend-only) share the same logic
      // and each getCustomModels localStorage read happens at most once.
      const applyClaudeModel = (modelId: string) => {
        const customs = getCustomModels('claude-custom-models');
        // A saved custom id is restored verbatim even if it is in the retired
        // table; only built-in retired ids are migrated to their replacement.
        const customIds = new Set(customs.map(m => m.id));
        const normalized = normalizeClaudeModelId(strip1MContextSuffix(modelId), customIds);
        if (normalized.startsWith('ccs-claude-') || CLAUDE_MODELS.find(m => m.id === normalized) || customs.find(m => m.id === normalized)) {
          restoredClaudeModel = normalized;
          setSelectedClaudeModel(normalized);
        }
      };
      const applyCodexModel = (modelId: string) => {
        // Codex catalogs are dynamic (config.toml `model` + model_catalog_json),
        // so any non-empty saved id is accepted — same policy as CLI providers.
        // A stale id is corrected by the catalog auto-select once the fetch lands.
        if (typeof modelId === 'string' && modelId.trim().length > 0) {
          restoredCodexModel = modelId;
          setSelectedCodexModel(modelId);
        }
      };
      // CLI catalogs are dynamic (user-defined Grok profiles, backend-reported
      // Kimi/OpenCode models), so any non-empty saved id is accepted.
      const makeCliModelApplier = (apply: (id: string) => void) => (modelId: unknown) => {
        if (typeof modelId === 'string' && modelId.trim().length > 0) {
          apply(modelId);
        }
      };
      const applyGrokModel = makeCliModelApplier((id) => {
        // Migrate stale sentinel / legacy ids saved by older versions — mirrors
        // normalizeGrokModelId in ai-bridge/services/grok/grok-utils.js.
        const lower = id.trim().toLowerCase();
        const sentinel = ['grok', 'default', '(default)', 'grok-4.5'].includes(lower);
        const normalized = sentinel ? GROK_DEFAULT_MODEL_ID : id;
        restoredGrokModel = normalized;
        setSelectedGrokModel(normalized);
      });
      const applyKimiModel = makeCliModelApplier((id) => {
        restoredKimiModel = id;
        setSelectedKimiModel(id);
      });
      const applyMiniMaxModel = makeCliModelApplier((id) => {
        restoredMiniMaxModel = id;
        setSelectedMiniMaxModel(id);
      });
      const applyZcodeModel = makeCliModelApplier((id) => {
        restoredZcodeModel = id;
        setSelectedZcodeModel(id);
      });
      const applyOpenCodeModel = makeCliModelApplier((id) => {
        restoredOpenCodeModel = id;
        setSelectedOpenCodeModel(id);
      });
      const applyPiModel = makeCliModelApplier((id) => {
        restoredPiModel = id;
        setSelectedPiModel(id);
      });
      const applyOmpModel = makeCliModelApplier((id) => {
        restoredOmpModel = id;
        setSelectedOmpModel(id);
      });
      const applyDshModel = makeCliModelApplier((id) => {
        restoredDshModel = id;
        setSelectedDshModel(id);
      });
      const applyDevinModel = makeCliModelApplier((id) => {
        restoredDevinModel = id;
        setSelectedDevinModel?.(id);
      });
      const applyGeminiModel = makeCliModelApplier((id) => {
        restoredGeminiModel = id;
        setSelectedGeminiModel(id);
      });

      if (saved) {
        const state = JSON.parse(saved);
        restoredCodexSettings = migrateCodexSettingsSnapshot(state);
        setCodexCollaborationMode?.(restoredCodexSettings.collaborationMode);
        setCodexApprovalPreset?.(restoredCodexSettings.approvalPreset);
        setCodexSandboxSelection?.(restoredCodexSettings.sandboxSelection);
        setCodexSandboxSource?.(restoredCodexSettings.sandboxSource);

        // Backend-supplied provider wins. We still fall through the rest of the
        // hydration so non-provider preferences (permission mode, reasoning
        // effort, codex fast mode, …) are restored from localStorage.
        const providerCandidate = hasBackendProvider ? initialTabProvider : state.provider;
        if (['claude', 'codex'].includes(providerCandidate) || isCliOnlyProvider(providerCandidate)) {
          restoredProvider = providerCandidate;
          setCurrentProvider(providerCandidate);
        }

        const restoredClaudeMode = normalizeRestoredPermissionMode(state.claudePermissionMode);
        if (restoredClaudeMode) {
          // Claude's own postures — a stale/corrupted snapshot carrying a
          // provider-specific id (smol/slow/sandbox) must not ride claude turns.
          restoredClaudePermissionMode = CLAUDE_PERMISSION_MODE_IDS.has(restoredClaudeMode)
            ? restoredClaudeMode
            : 'default';
        }
        const restoredCodexMode = normalizeRestoredPermissionMode(state.codexPermissionMode);
        if (restoredCodexMode) {
          restoredCodexPermissionMode = restoredCodexMode;
        }
        const restoredGrokMode = normalizeRestoredPermissionMode(state.grokPermissionMode);
        if (restoredGrokMode) {
          restoredGrokPermissionMode = normalizeCliPermissionMode(restoredGrokMode, 'grok');
        }
        const restoredKimiMode = normalizeRestoredPermissionMode(state.kimiPermissionMode);
        if (restoredKimiMode) {
          restoredKimiPermissionMode = normalizeCliPermissionMode(restoredKimiMode, 'kimi');
        }
        const restoredMiniMaxMode = normalizeRestoredPermissionMode(state.miniMaxPermissionMode);
        if (restoredMiniMaxMode) {
          restoredMiniMaxPermissionMode = normalizeCliPermissionMode(restoredMiniMaxMode, 'minimax');
        }
        const restoredZcodeMode = normalizeRestoredPermissionMode(state.zcodePermissionMode);
        if (restoredZcodeMode) {
          restoredZcodePermissionMode = normalizeCliPermissionMode(restoredZcodeMode, 'zcode');
        }
        const restoredOpenCodeMode = normalizeRestoredPermissionMode(state.openCodePermissionMode);
        if (restoredOpenCodeMode) {
          restoredOpenCodePermissionMode = normalizeCliPermissionMode(restoredOpenCodeMode, 'opencode');
        }
        const restoredPiMode = normalizeRestoredPermissionMode(state.piPermissionMode);
        if (restoredPiMode) {
          restoredPiPermissionMode = normalizeCliPermissionMode(restoredPiMode, 'pi');
        }
        if (isRestorableOmpMode(state.ompPermissionMode)) {
          const restoredOmpMode = state.ompPermissionMode === 'autoEdit'
            ? 'default'
            : state.ompPermissionMode;
          restoredOmpPermissionMode = normalizeCliPermissionMode(restoredOmpMode, 'omp');
        }
        const restoredDshMode = normalizeRestoredPermissionMode(state.dshPermissionMode);
        if (restoredDshMode) {
          restoredDshPermissionMode = normalizeCliPermissionMode(restoredDshMode, 'dsh');
        }
        if (state.geminiPermissionMode === 'sandbox') {
          // Migrate legacy Gemini "sandbox" permissionMode to the independent sandbox toggle.
          restoredGeminiPermissionMode = 'default';
          restoredGeminiSandbox = true;
        } else if (isValidPermissionMode(state.geminiPermissionMode)) {
          restoredGeminiPermissionMode = normalizeCliPermissionMode(state.geminiPermissionMode, 'gemini');
        }
        const restoredDevinMode = normalizeRestoredPermissionMode(state.devinPermissionMode);
        if (restoredDevinMode) {
          restoredDevinPermissionMode = normalizeCliPermissionMode(restoredDevinMode, 'devin');
        }

        if (typeof state.longContextEnabled === 'boolean') {
          restoredLongContextEnabled = state.longContextEnabled;
          setLongContextEnabled(state.longContextEnabled);
        }

        if (isReasoningEffort(state.reasoningEffort)) {
          setReasoningEffort(state.reasoningEffort);
        }
        if (typeof state.claudeUltracode === 'boolean') {
          setClaudeUltracode?.(state.claudeUltracode);
        }
        if (typeof state.geminiSandbox === 'boolean') {
          restoredGeminiSandbox = state.geminiSandbox;
        }
        if (isCodexFastMode(state.codexFastMode)) {
          restoredCodexFastMode = state.codexFastMode;
          setCodexFastMode(restoredCodexFastMode);
        }
        if (isValidDshPreset(state.dshPreset)) {
          restoredDshPreset = state.dshPreset;
          setDshPreset(restoredDshPreset);
        }

        const claudeModelCandidate = hasBackendModel && restoredProvider === 'claude'
          ? initialTabModel
          : state.claudeModel;
        applyClaudeModel(claudeModelCandidate);

        const codexModelCandidate = hasBackendModel && restoredProvider === 'codex'
          ? initialTabModel
          : state.codexModel;
        applyCodexModel(codexModelCandidate);

        const grokModelCandidate = hasBackendModel && restoredProvider === 'grok'
          ? initialTabModel
          : state.grokModel;
        applyGrokModel(grokModelCandidate);

        const kimiModelCandidate = hasBackendModel && restoredProvider === 'kimi'
          ? initialTabModel
          : state.kimiModel;
        applyKimiModel(kimiModelCandidate);

        const miniMaxModelCandidate = hasBackendModel && restoredProvider === 'minimax'
          ? initialTabModel
          : state.miniMaxModel;
        applyMiniMaxModel(miniMaxModelCandidate);

        const zcodeModelCandidate = hasBackendModel && restoredProvider === 'zcode'
          ? initialTabModel
          : state.zcodeModel;
        applyZcodeModel(zcodeModelCandidate);

        const openCodeModelCandidate = hasBackendModel && restoredProvider === 'opencode'
          ? initialTabModel
          : state.openCodeModel;
        applyOpenCodeModel(openCodeModelCandidate);

        const piModelCandidate = hasBackendModel && restoredProvider === 'pi'
          ? initialTabModel
          : state.piModel;
        applyPiModel(piModelCandidate);

        const ompModelCandidate = hasBackendModel && restoredProvider === 'omp'
          ? initialTabModel
          : state.ompModel;
        applyOmpModel(ompModelCandidate);
        const dshModelCandidate = hasBackendModel && restoredProvider === 'dsh'
          ? initialTabModel
          : state.dshModel;
        applyDshModel(dshModelCandidate);

        const geminiModelCandidate = hasBackendModel && restoredProvider === 'gemini'
          ? initialTabModel
          : state.geminiModel;
        applyGeminiModel(geminiModelCandidate);

        const devinModelCandidate = hasBackendModel && restoredProvider === 'devin'
          ? initialTabModel
          : state.devinModel;
        applyDevinModel(devinModelCandidate);
      } else if (hasBackendProvider) {
        // No localStorage yet (fresh user) but backend supplied a provider:
        // honor it so the tab starts with the right provider.
        restoredProvider = initialTabProvider;
        setCurrentProvider(initialTabProvider);
        if (hasBackendModel) {
          if (initialTabProvider === 'claude') applyClaudeModel(initialTabModel);
          else if (initialTabProvider === 'codex') applyCodexModel(initialTabModel);
          else if (initialTabProvider === 'grok') applyGrokModel(initialTabModel);
          else if (initialTabProvider === 'kimi') applyKimiModel(initialTabModel);
          else if (initialTabProvider === 'minimax') applyMiniMaxModel(initialTabModel);
          else if (initialTabProvider === 'zcode') applyZcodeModel(initialTabModel);
          else if (initialTabProvider === 'opencode') applyOpenCodeModel(initialTabModel);
          else if (initialTabProvider === 'pi') applyPiModel(initialTabModel);
          else if (initialTabProvider === 'omp') applyOmpModel(initialTabModel);
          else if (initialTabProvider === 'dsh') applyDshModel(initialTabModel);
          else if (initialTabProvider === 'gemini') applyGeminiModel(initialTabModel);
          else if (initialTabProvider === 'devin') applyDevinModel(initialTabModel);
        }
        setCodexCollaborationMode?.(restoredCodexSettings.collaborationMode);
        setCodexApprovalPreset?.(restoredCodexSettings.approvalPreset);
        setCodexSandboxSelection?.(restoredCodexSettings.sandboxSelection);
        setCodexSandboxSource?.(restoredCodexSettings.sandboxSource);
      }

      // An explicit tab effort overrides shared preferences. A new Java tab has
      // null effort and inherits the last-used preference (or the hook default).
      if (isReasoningEffort(window.__INITIAL_TAB_REASONING_EFFORT__)) {
        setReasoningEffort(window.__INITIAL_TAB_REASONING_EFFORT__);
      }
      if (typeof window.__INITIAL_TAB_CLAUDE_ULTRACODE__ === 'boolean') {
        setClaudeUltracode?.(window.__INITIAL_TAB_CLAUDE_ULTRACODE__);
      }
      const tabGeminiSandbox = window.__INITIAL_TAB_GEMINI_SANDBOX__ ?? restoredGeminiSandbox;
      if (typeof tabGeminiSandbox === 'boolean') {
        setGeminiSandbox?.(tabGeminiSandbox);
      }

      // Reconcile omp mode⇔model pairs saved by builds before the two were
      // unified: a role id on either side wins and is mirrored onto the other,
      // so a stale { model: 'auto', mode: 'smol' } restores as model 'smol'.
      // Static roles only — snapshots from those builds predate dynamic roles.
      if (OMP_ROLE_MODEL_IDS.has(restoredOmpModel)) {
        restoredOmpPermissionMode = restoredOmpModel;
      } else if (
        OMP_ROLE_MODEL_IDS.has(restoredOmpPermissionMode)
        && restoredOmpModel === OMP_DEFAULT_MODEL_ID
      ) {
        applyOmpModel(restoredOmpPermissionMode);
      }

      const initialPermissionMode: PermissionMode = restoredProvider === 'codex'
        ? restoredCodexPermissionMode
        : restoredProvider === 'grok'
          ? restoredGrokPermissionMode
          : restoredProvider === 'kimi'
            ? restoredKimiPermissionMode
            : restoredProvider === 'minimax'
              ? restoredMiniMaxPermissionMode
              : restoredProvider === 'zcode'
                ? restoredZcodePermissionMode
              : restoredProvider === 'opencode'
              ? restoredOpenCodePermissionMode
              : restoredProvider === 'pi'
                ? restoredPiPermissionMode
                : restoredProvider === 'omp'
                  ? restoredOmpPermissionMode
                  : restoredProvider === 'dsh'
                    ? restoredDshPermissionMode
                    : restoredProvider === 'gemini'
                      ? restoredGeminiPermissionMode
                      : restoredProvider === 'devin'
                        ? restoredDevinPermissionMode
                        : restoredClaudePermissionMode;
      setClaudePermissionMode(restoredClaudePermissionMode);
      setCodexPermissionMode(restoredCodexPermissionMode);
      setGrokPermissionMode(restoredGrokPermissionMode);
      setKimiPermissionMode(restoredKimiPermissionMode);
      setMiniMaxPermissionMode(restoredMiniMaxPermissionMode);
      setZcodePermissionMode(restoredZcodePermissionMode);
      setOpenCodePermissionMode(restoredOpenCodePermissionMode);
      setPiPermissionMode(restoredPiPermissionMode);
      setOmpPermissionMode(restoredOmpPermissionMode);
      setDshPermissionMode(restoredDshPermissionMode);
      setGeminiPermissionMode(restoredGeminiPermissionMode);
      setDevinPermissionMode?.(restoredDevinPermissionMode);
      setPermissionMode(initialPermissionMode);

      let syncRetryCount = 0;
      const MAX_SYNC_RETRIES = 30;

      const syncToBackend = () => {
        // The retry loop used to outlive the component: a pending timer fired
        // after teardown/unmount and touched `window` on a disposed page
        // (vitest reports it as an unhandled "window is not defined" error).
        if (syncCancelled) {
          return;
        }
        if (window.sendToJava) {
          // Native watchdog reload reuses the original HTML snapshot. Java
          // pushes the current Session state after frontend_ready; echoing the
          // stale boot snapshot would route the existing transcript incorrectly.
          if (window.__CCGUI_RECOVERY_RELOAD__ === true) {
            return;
          }
          sendBridgeEvent('set_provider', restoredProvider);
          const modelToSync = restoredProvider === 'codex'
            ? restoredCodexModel
            : restoredProvider === 'grok'
              ? restoredGrokModel
              : restoredProvider === 'kimi'
                ? restoredKimiModel
                : restoredProvider === 'minimax'
                  ? restoredMiniMaxModel
                  : restoredProvider === 'zcode'
                    ? restoredZcodeModel
                  : restoredProvider === 'opencode'
                  ? restoredOpenCodeModel
                  : restoredProvider === 'pi'
                    ? restoredPiModel
                    : restoredProvider === 'omp'
                      ? restoredOmpModel
                      : restoredProvider === 'dsh'
                        ? restoredDshModel
                        : restoredProvider === 'gemini'
                          ? restoredGeminiModel
                          : restoredProvider === 'devin'
                            ? restoredDevinModel
                            : apply1MContextSuffix(restoredClaudeModel, restoredLongContextEnabled);
          sendBridgeEvent('set_model', modelToSync);
          // Import a saved Gemini choice when the active tab needs it.
          if (restoredProvider === 'gemini'
            && window.__INITIAL_TAB_GEMINI_SANDBOX__ === undefined
            && restoredGeminiSandbox !== undefined) {
            sendBridgeEvent('set_gemini_sandbox', String(restoredGeminiSandbox));
          }
          // Do NOT push the permission mode to Java on boot. Java is the source
          // of truth for the mode (persisted app-level in PropertiesComponent,
          // which survives a plugin reinstall) and the webview seeds its own mode
          // FROM Java via get_mode → onModeReceived. Our localStorage copy is
          // wiped on reinstall, so pushing it here would clobber the surviving
          // Java value with 'default' — the reported "reinstall forgets Full Auto" bug.
          // The mode is only sent to Java on an explicit user switch
          // (handleModeSelect → set_mode).
          sendBridgeEvent('set_codex_fast_mode', restoredCodexFastMode);
          // Restore the scope and preset atomically. Java supplies the live permission mode.
          const { collaborationMode, approvalPreset, sandboxSelection, sandboxSource } = restoredCodexSettings;
          sendBridgeEvent('codex_update_settings', JSON.stringify({
            settings: { collaborationMode, approvalPreset, sandboxSelection, sandboxSource },
          }));
          if (restoredProvider === 'dsh') {
            sendBridgeEvent('set_dsh_preset', restoredDshPreset);
          }
        } else {
          syncRetryCount++;
          if (syncRetryCount < MAX_SYNC_RETRIES) {
            syncTimer = window.setTimeout(syncToBackend, 100);
          }
        }
      };
      syncTimer = window.setTimeout(syncToBackend, 200);
    } catch {
      // Failed to load model selection state — fall back to defaults already
      // set by individual slice hooks.
    }
    return () => {
      syncCancelled = true;
      if (syncTimer !== undefined) {
        window.clearTimeout(syncTimer);
      }
    };
  }, []);

  // Persist snapshot whenever any of the persisted keys change.
  useEffect(() => {
    let retryTimer: number | undefined;
    let retryCount = 0;

    const persistWhenPageContextIsReady = () => {
      const pageContextPending = window.__CCGUI_PAGE_CONTEXT_READY__ !== true;
      const recoveryStatePending = window.__CCGUI_RECOVERY_RELOAD__ === true
        && window.__CCGUI_RECOVERY_STATE_APPLIED__ !== true;

      // React may mount before onLoadEnd/fallback establishes the runtime page
      // context. Never publish provisional HTML/default state to the localStorage
      // snapshot shared by every tab. Keep the same fast-then-slow retry policy as
      // bridge startup so delayed remote JCEF initialization can still settle.
      if (pageContextPending || recoveryStatePending) {
        retryCount += 1;
        retryTimer = window.setTimeout(
          persistWhenPageContextIsReady,
          retryCount < 50 ? 100 : 1000,
        );
        return;
      }

      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          provider: currentProvider,
          claudeModel: selectedClaudeModel,
          codexModel: selectedCodexModel,
          claudePermissionMode,
          codexPermissionMode,
          grokModel: selectedGrokModel,
          kimiModel: selectedKimiModel,
          miniMaxModel: selectedMiniMaxModel,
          zcodeModel: selectedZcodeModel,
          openCodeModel: selectedOpenCodeModel,
          piModel: selectedPiModel,
          ompModel: selectedOmpModel,
          dshModel: selectedDshModel,
          geminiModel: selectedGeminiModel,
          devinModel: selectedDevinModel,
          grokPermissionMode,
          kimiPermissionMode,
          miniMaxPermissionMode,
          zcodePermissionMode,
          openCodePermissionMode,
          piPermissionMode,
          ompPermissionMode,
          dshPermissionMode,
          geminiPermissionMode,
          devinPermissionMode,
          longContextEnabled,
          reasoningEffort,
          claudeUltracode,
          geminiSandbox,
          codexFastMode,
          dshPreset,
          codexCollaborationMode,
          codexApprovalPreset,
          codexSandboxSelection,
          codexSandboxSource,
        }));
      } catch {
        // Failed to save model selection state — non-fatal.
      }
    };

    persistWhenPageContextIsReady();
    return () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
      }
    };
  }, [
    currentProvider,
    selectedClaudeModel,
    selectedCodexModel,
    claudePermissionMode,
    codexPermissionMode,
    selectedGrokModel,
    selectedKimiModel,
    selectedMiniMaxModel,
    selectedZcodeModel,
    selectedOpenCodeModel,
    selectedPiModel,
    selectedOmpModel,
    selectedDshModel,
    grokPermissionMode,
    kimiPermissionMode,
    miniMaxPermissionMode,
    zcodePermissionMode,
    openCodePermissionMode,
    piPermissionMode,
    ompPermissionMode,
    dshPermissionMode,
    geminiPermissionMode,
    longContextEnabled,
    reasoningEffort,
    claudeUltracode,
    geminiSandbox,
    codexFastMode,
    dshPreset,
    codexCollaborationMode,
    codexApprovalPreset,
    codexSandboxSelection,
    codexSandboxSource,
    selectedGeminiModel,
    selectedDevinModel,
    devinPermissionMode,
  ]);
}
