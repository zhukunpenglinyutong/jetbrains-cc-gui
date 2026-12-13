import { useSyncExternalStore } from 'react';

let activeSessionId: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function setClaudeFollowUpSession(sessionId: string | null): boolean {
  if (activeSessionId === sessionId) return false;
  activeSessionId = sessionId;
  for (const listener of listeners) listener();
  return true;
}

/** A native follow-up occupies the runtime while the foreground stream is idle. */
export function useClaudeFollowUpActivity(provider: string, sessionId: string | null): boolean {
  return useSyncExternalStore(subscribe, () =>
    provider === 'claude' && sessionId !== null && sessionId === activeSessionId);
}
