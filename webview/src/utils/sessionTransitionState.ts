/** Session swaps transfer frontend ownership only on the matching backend clear. */
interface SessionTransition {
  token: string | null;
  targetSessionId: string | null;
  phase: 'preparing' | 'accepted';
  commit: (() => void) | null;
  restoreTitle?: () => void;
  completion: (() => void) | null;
  retryable: boolean;
  acknowledged: boolean;
  preserveDraft: boolean;
}

interface TranscriptSnapshot {
  readonly identity: string;
  readonly firstSessionId: string | null;
}

let transition: SessionTransition | null = null;
const pageIdentity = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
let clearCount = 0;
let transcript: TranscriptSnapshot = { identity: `${pageIdentity}:${clearCount}`, firstSessionId: null };
// The input can outlive the conversation when the user explicitly switches CLI.
let draftIdentity = transcript.identity;
const transcriptListeners = new Set<() => void>();
const retiredTokens = new Set<string>();
const listeners = new Set<() => void>();

export const getSessionTransitionPending = (): boolean => transition !== null;
/** A watchdog reload must receive and commit the Java tab settings before it can route a send. */
export const isTabRecoveryPending = (committed = window.__CCGUI_RECOVERY_STATE_APPLIED__): boolean =>
  window.__CCGUI_RECOVERY_RELOAD__ === true && committed !== true;
/** The first assigned ID owns reviews submitted while this transcript was anonymous. */
export const getTranscriptSnapshot = () => transcript;
export const getTranscriptIdentity = (): string => transcript.identity;
export const getDraftIdentity = (): string => draftIdentity;
export function subscribeTranscript(listener: () => void): () => void {
  transcriptListeners.add(listener);
  return () => { transcriptListeners.delete(listener); };
}
export function noteTranscriptSessionId(sessionId: string | null, previousSessionId?: string | null): void {
  if (!sessionId) return;
  // The first SDK ID belongs to the open chat. A later ID can replace it
  // without a preceding clear, in which case pending pastes must retire.
  const replaced = previousSessionId != null && previousSessionId !== sessionId;
  if (!replaced && transcript.firstSessionId !== null) return;
  if (replaced) draftIdentity = `${transcript.identity}:${sessionId}`;
  if (transcript.firstSessionId === null) transcript = { ...transcript, firstSessionId: sessionId };
  for (const listener of transcriptListeners) listener();
}
// Undo and Diff replies can finish after their transcript was cleared.
const retiredTranscriptSessions = new Map<string, string>();
/** The session a cleared transcript became, if it got an ID before it was cleared. */
export const getRetiredTranscriptSessionId = (identity: string): string | undefined => retiredTranscriptSessions.get(identity);
export function advanceTranscriptIdentity(transitionToken?: string): void {
  if (transcript.firstSessionId !== null) {
    retiredTranscriptSessions.set(transcript.identity, transcript.firstSessionId);
    if (retiredTranscriptSessions.size > 32) retiredTranscriptSessions.delete(retiredTranscriptSessions.keys().next().value!);
  }
  clearCount += 1;
  transcript = { identity: `${pageIdentity}:${clearCount}`, firstSessionId: null };
  if (!transitionToken || transition?.token !== transitionToken || !transition.preserveDraft) {
    draftIdentity = transcript.identity;
  }
  for (const listener of transcriptListeners) listener();
}
export const getSessionTransitionToken = (): string | null => transition?.token ?? null;
export const isSessionTransitionPreparing = (): boolean => transition?.phase === 'preparing';
export const isSessionTransitionRetryable = (): boolean => transition?.retryable === true;
export const isSessionTransitionAcknowledged = (): boolean => transition?.acknowledged === true;
export const isRetiredSessionTransitionToken = (token: string): boolean => retiredTokens.has(token);

function retireCurrentToken(): void {
  if (!transition?.token) return;
  retireSessionTransitionToken(transition.token);
}

export function retireSessionTransitionToken(token: string): void {
  retiredTokens.add(token);
  if (retiredTokens.size > 128) retiredTokens.delete(retiredTokens.values().next().value!);
}

export function subscribeSessionTransition(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function prepareSessionTransition(
  nextSessionId: string | null, onCommit: () => void, token?: string | null, preserveDraft = false,
): void {
  if (transition?.token !== (token ?? null)) retireCurrentToken();
  transition = { token: token ?? null, targetSessionId: nextSessionId, phase: 'preparing', commit: onCommit, completion: null,
    retryable: false, acknowledged: token?.startsWith('backend:') === true, preserveDraft };
  for (const listener of listeners) listener();
}

export function acknowledgeSessionTransition(token: string): void {
  if (transition?.token === token) transition.acknowledged = true;
}

/** Tokened late replies are rejected even after their transaction has finished. */
export function isCurrentSessionTransitionCallback(token?: string): boolean {
  return (token || null) === (transition?.token ?? null);
}

/** A timeout is not proof of failure; only an explicit replacement may supersede it. */
export function markSessionTransitionTimedOut(token?: string): boolean {
  if (!transition || !isCurrentSessionTransitionCallback(token)) return false;
  transition.retryable = true;
  return true;
}

/** Identity is data, never an acknowledgement that cleanup/acceptance succeeded. */
export function isExpectedSessionTransitionId(sessionId: string | null): boolean {
  if (!transition) return true;
  return transition.phase === 'accepted' && (sessionId || null) === transition.targetSessionId;
}

export function commitPendingSessionTransition(token?: string): boolean {
  if (!isCurrentSessionTransitionCallback(token) || transition?.phase !== 'preparing') return false;
  const apply = transition.commit;
  transition.commit = null;
  transition.phase = 'accepted';
  transition.acknowledged = true;
  apply?.();
  return true;
}

/** An early title belongs only to the switch that requested its session. */
export function deferSessionHistoryTitle(sessionId: string, apply: () => void): void {
  if (transition?.phase === 'preparing' && transition.targetSessionId === sessionId) {
    transition.restoreTitle = apply;
  }
}

/** A completion that overtakes clear cannot commit or release the wrong view. */
export function deferSessionTransitionCompletion(token: string | undefined, complete: () => void): boolean {
  if (!isCurrentSessionTransitionCallback(token)) return true;
  if (transition?.phase !== 'preparing') return false;
  transition.completion = complete;
  return true;
}

/** Called at the end of clearMessages, after all reset effects are installed. */
export function flushSessionTransitionCompletion(): void {
  if (transition?.phase !== 'accepted') return;
  const { restoreTitle, completion } = transition;
  transition.restoreTitle = undefined;
  transition.completion = null;
  restoreTitle?.();
  completion?.();
}

/** Internal cleanup; external callbacks must check their token before calling. */
export function finishSessionTransition(): void {
  const changed = transition !== null;
  retireCurrentToken();
  transition = null;
  if (changed) for (const listener of listeners) listener();
}
