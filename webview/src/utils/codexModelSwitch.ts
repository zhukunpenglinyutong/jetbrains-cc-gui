import { STORAGE_KEYS, validateCodexCustomModels } from '../types/provider';
import { getTranscriptIdentity } from './sessionTransitionState';

let switchingTranscript: string | null = null;
let choiceRevision = 0;

export function getCodexModelSelectionRevision() {
  return choiceRevision;
}

const listeners = new Set<() => void>();

export function subscribeCodexModelSwitch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isCodexModelSwitchPending() {
  return switchingTranscript === getTranscriptIdentity();
}

export function setCodexModelSwitchPending(pending: boolean) {
  if (pending) choiceRevision++;
  else restore = undefined;
  switchingTranscript = pending ? getTranscriptIdentity() : null;
  for (const listener of listeners) listener();
}

// Restored models and automatic replacements need a confirmed session route.
type RestoreSource = 'restore' | 'provider-switch' | 'fallback';
let restore: { transcript: string; modelId: string; supplierId: string; source: RestoreSource } | undefined;

export function queueCodexModelRestore(
  modelId: string, supplierId: string, refresh = true, source: RestoreSource = 'restore',
) {
  restore = { transcript: getTranscriptIdentity(), modelId, supplierId, source };
  setCodexModelSwitchPending(true);
  if (refresh) window.dispatchEvent(new Event('session-suppliers-refresh'));
}

export function getCodexModelRestore() {
  return restore?.transcript === getTranscriptIdentity() ? restore : undefined;
}

export function restoreCodexBinding(modelId: string, source: RestoreSource = 'restore') {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEYS.CODEX_CUSTOM_MODELS) ?? '[]');
    const supplier = validateCodexCustomModels(saved).find(item => item.id === modelId)?.supplierId;
    if (supplier) {
      queueCodexModelRestore(modelId, supplier, true, source);
      return true;
    }
  } catch {
    // Invalid catalog data cannot supply a route.
  }
  return false;
}

// An older set_model callback can still be in transit when the bound selection commits.
let expected: { transcript: string; modelId: string } | undefined;
export function expectCodexModel(modelId: string) {
  choiceRevision++;
  expected = { transcript: getTranscriptIdentity(), modelId };
}
export function acceptsCodexConfirmation(modelId: string) {
  return !isCodexModelSwitchPending()
    && (expected?.transcript !== getTranscriptIdentity() || expected.modelId === modelId);
}
