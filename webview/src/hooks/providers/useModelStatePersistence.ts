import { useEffect, useRef, type RefObject } from 'react';
import { sendBridgeEvent } from '../../utils/bridge';
import { getCodexModelRestore, getCodexModelSelectionRevision, restoreCodexBinding } from '../../utils/codexModelSwitch';
import { getTranscriptIdentity } from '../../utils/sessionTransitionState';
import type { CodexFastMode, PermissionMode, ReasoningEffort } from '../../components/ChatInputBox/types';
import {
  resolveProviderModel,
  type CodexApprovalPreset,
  type CodexCollaborationMode,
  type CodexSandboxSelection,
  type CodexSandboxSource,
} from '../modelProviderStateHelpers';
import { restoreModelState, type ModelStateSetters, type RestoredModelState } from './modelStateRestore';

const STORAGE_KEY = 'model-selection-state';
const MAX_SYNC_ATTEMPTS = 30;

export interface UseModelStatePersistenceOptions extends ModelStateSetters {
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
  grokPermissionMode: PermissionMode;
  kimiPermissionMode: PermissionMode;
  miniMaxPermissionMode: PermissionMode;
  zcodePermissionMode: PermissionMode;
  openCodePermissionMode: PermissionMode;
  piPermissionMode: PermissionMode;
  ompPermissionMode: PermissionMode;
  dshPermissionMode: PermissionMode;
  geminiPermissionMode: PermissionMode;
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

type ClaudeChoice = { id: string; longContextEnabled: boolean };

function syncBootSelection(
  state: RestoredModelState, claudeForSync: RefObject<ClaudeChoice>, syncModel: boolean,
) {
  // Native watchdog reload reuses the original HTML snapshot. Java pushes the
  // current Session state after frontend_ready. Echoing the stale boot snapshot
  // would route the existing transcript incorrectly.
  if (window.__CCGUI_RECOVERY_RELOAD__ === true) return;

  const { provider, models, geminiSandbox, codexSettings } = state;
  sendBridgeEvent('set_provider', provider);
  if (syncModel) {
    const { id, longContextEnabled } = claudeForSync.current;
    sendBridgeEvent('set_model', resolveProviderModel(provider, { ...models, claude: id }, longContextEnabled));
  } else if (getCodexModelRestore()) {
    window.dispatchEvent(new Event('session-suppliers-refresh'));
  }
  // Import a saved Gemini choice when the active tab needs it.
  if (provider === 'gemini' && window.__INITIAL_TAB_GEMINI_SANDBOX__ === undefined && geminiSandbox !== undefined) {
    sendBridgeEvent('set_gemini_sandbox', String(geminiSandbox));
  }
  // Do NOT push the permission mode to Java on boot. Java is the source
  // of truth for the mode (persisted app-level in PropertiesComponent,
  // which survives a plugin reinstall) and the webview seeds its own mode
  // FROM Java via get_mode → onModeReceived. Our localStorage copy is
  // wiped on reinstall, so pushing it here would clobber the surviving
  // Java value with 'default' — the reported "reinstall forgets Full Auto" bug.
  // The mode is only sent to Java on an explicit user switch
  // (handleModeSelect → set_mode).

  sendBridgeEvent('set_codex_fast_mode', state.codexFastMode);
  // Restore the scope and preset atomically. Java supplies the live permission mode.
  const { collaborationMode, approvalPreset, sandboxSelection, sandboxSource } = codexSettings;
  sendBridgeEvent('codex_update_settings', JSON.stringify({
    settings: { collaborationMode, approvalPreset, sandboxSelection, sandboxSource },
  }));
  if (provider === 'dsh') {
    sendBridgeEvent('set_dsh_preset', state.dshPreset);
  }
}

function scheduleBootSync(sync: () => void) {
  let cancelled = false;
  let attempts = 0;
  const trySync = () => {
    // A late timer must not touch window after a JCEF page is disposed.
    if (cancelled) return;
    if (window.sendToJava) {
      sync();
    } else if (++attempts < MAX_SYNC_ATTEMPTS) {
      timer = window.setTimeout(trySync, 100);
    }
  };
  let timer = window.setTimeout(trySync, 200);
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
  };
}

function persistWhenReady(snapshot: () => object) {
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
      localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot()));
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
    claudeUltracode = false,
    geminiSandbox = false,
    codexFastMode,
    dshPreset,
    codexCollaborationMode = 'default',
    codexApprovalPreset = 'request',
    codexSandboxSelection = 'workspace-write',
    codexSandboxSource = 'default',
  } = options;

  // The supplier reply or a user pick can replace the boot model before the
  // deferred bridge sync runs. Keep the pending write aligned with the UI.
  const providerForSync = useRef(currentProvider);
  useEffect(() => {
    providerForSync.current = currentProvider;
  }, [currentProvider]);
  const claudeForSync = useRef({ id: selectedClaudeModel, longContextEnabled });
  useEffect(() => {
    claudeForSync.current = { id: selectedClaudeModel, longContextEnabled };
  }, [selectedClaudeModel, longContextEnabled]);

  // Restore once per tab. The slice setters are stable across renders.
  useEffect(() => {
    try {
      const state = restoreModelState(localStorage.getItem(STORAGE_KEY), options);
      claudeForSync.current = { id: state.models.claude, longContextEnabled: state.longContextEnabled };
      providerForSync.current = state.provider;
      const restoreBinding = state.provider === 'codex'
        && !window.__CCGUI_RECOVERY_RELOAD__ && restoreCodexBinding(state.models.codex);
      const bootTranscript = getTranscriptIdentity();
      const bootModelRevision = getCodexModelSelectionRevision();
      return scheduleBootSync(() => {
        if (providerForSync.current !== state.provider || getTranscriptIdentity() !== bootTranscript) return;
        syncBootSelection(state, claudeForSync,
          !restoreBinding && getCodexModelSelectionRevision() === bootModelRevision);
      });
    } catch {
      // Failed to load model selection state — fall back to defaults already
      // set by individual slice hooks.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Persist snapshot whenever any of the persisted keys change.
  useEffect(() => persistWhenReady(() => ({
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
  })), [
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
  ]);
}
