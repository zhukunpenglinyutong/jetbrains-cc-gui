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
