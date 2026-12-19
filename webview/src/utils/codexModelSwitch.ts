import { getTranscriptIdentity } from './sessionTransitionState';

let switchingTranscript: string | null = null;
const listeners = new Set<() => void>();

export function subscribeCodexModelSwitch(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function isCodexModelSwitchPending() {
  return switchingTranscript === getTranscriptIdentity();
}

export function setCodexModelSwitchPending(pending: boolean) {
  switchingTranscript = pending ? getTranscriptIdentity() : null;
  for (const listener of listeners) listener();
}

// A local-only model restore has no acknowledged session route yet.
let restore: { transcript: string; modelId: string; supplierId: string } | undefined;

export function queueCodexModelRestore(modelId: string, supplierId: string) {
  restore = { transcript: getTranscriptIdentity(), modelId, supplierId };
  setCodexModelSwitchPending(true);
  window.dispatchEvent(new Event('session-suppliers-refresh'));
}

export function takeCodexModelRestore() {
  const pending = restore;
  restore = undefined;
  return pending?.transcript === getTranscriptIdentity() ? pending : undefined;
}
