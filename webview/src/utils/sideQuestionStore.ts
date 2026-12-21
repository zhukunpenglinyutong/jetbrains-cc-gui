/**
 * Side question (/btw) panel state.
 *
 * Kept outside the main messages state on purpose: side questions and their
 * answers never enter the conversation transcript or the main loading state.
 * Uses an external store so the bridge callback, the message sender, and the
 * floating panel can share it without prop drilling.
 *
 * Each chat session keeps its own side-question thread. Closing the panel only
 * hides it, so the previous questions and answers are restored the next time
 * /btw is used in the same session (bare /btw reopens the panel with that
 * thread). The panel's clear action is the explicit way to drop a session's
 * side-question history.
 */

import { sendBridgeEvent } from './bridge';
import { getTranscriptIdentity, getTranscriptSnapshot } from './sessionTransitionState';

interface SideQuestionBinding {
  sessionId: string | null;
  runtimeSessionEpoch: string;
  supplierId: string | null;
}

const MAX_STORED_SESSIONS = 24;
const MAX_TURNS_PER_SESSION = 50;
const CANCELLED_ERROR = 'Side question cancelled.';
const SUPERSEDED_ERROR = 'Replaced by your next question.';
const STORAGE_PREFIX = 'ccgui:side-question:v1:';
const STORAGE_INDEX_KEY = `${STORAGE_PREFIX}index`;

export const SIDE_QUESTION_CANCELLED_CODE = 'side_question_cancelled';
export const SIDE_QUESTION_SUPERSEDED_CODE = 'side_question_superseded';

let binding: SideQuestionBinding | null = null;
let transcript: string | null = null;
let activeKey: string | null = null;
const threads = new Map<string, SideQuestionTurn[]>();

export function getSideQuestionBinding(): SideQuestionBinding | null {
  return transcript === getTranscriptIdentity() ? binding : null;
}

/** Session IDs own persisted threads; anonymous chats use their transcript identity. */
function sessionKey(sessionId: string | null, identity: string): string {
  return sessionId ? `session:${sessionId}` : `anon:${identity}`;
}

function sessionIdFromKey(key: string): string | null {
  return key.startsWith('session:') ? key.slice('session:'.length) : null;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function readStoredIndex(store: Storage): string[] {
  try {
    const parsed = JSON.parse(store.getItem(STORAGE_INDEX_KEY) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

function writeStoredIndex(store: Storage, ids: string[]): void {
  try {
    store.setItem(STORAGE_INDEX_KEY, JSON.stringify(ids));
  } catch {
    // Storage is unavailable or full; the in-memory thread still works.
  }
}

function removeStoredSession(store: Storage, sessionId: string): void {
  try {
    store.removeItem(STORAGE_PREFIX + sessionId);
  } catch {
    // Ignore storage failures.
  }
  writeStoredIndex(store, readStoredIndex(store).filter((id) => id !== sessionId));
}

function parseStoredTurns(raw: string): SideQuestionTurn[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const turns: SideQuestionTurn[] = [];
    for (const entry of parsed) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Record<string, unknown>;
      const question = typeof item.question === 'string' ? item.question.trim() : '';
      if (!question) continue;
      const id = typeof item.id === 'string' && item.id ? item.id : createSideQuestionRequestId();
      const requestId = typeof item.requestId === 'string' && item.requestId ? item.requestId : id;
      if (item.status === 'done' && typeof item.answer === 'string' && item.answer) {
        turns.push({ id, requestId, question, answer: item.answer, status: 'done' });
      } else if (item.status === 'error') {
        turns.push({
          id,
          requestId,
          question,
          answer: null,
          status: 'error',
          ...(typeof item.code === 'string' ? { code: item.code } : {}),
          ...(typeof item.error === 'string' ? { error: item.error } : {}),
        });
      }
    }
    return turns.slice(-MAX_TURNS_PER_SESSION);
  } catch {
    return [];
  }
}

function loadStoredThread(sessionId: string): SideQuestionTurn[] {
  const store = storage();
  if (!store) return [];
  try {
    const raw = store.getItem(STORAGE_PREFIX + sessionId);
    return raw ? parseStoredTurns(raw) : [];
  } catch {
    return [];
  }
}

/**
 * Persist the settled turns of a named session so a webview reload can restore
 * the thread. Pending turns are never written; a reload drops them like the
 * VS Code side-question panel does.
 */
function persistThread(key: string, turns: SideQuestionTurn[]): void {
  const sessionId = sessionIdFromKey(key);
  const store = storage();
  if (!sessionId || !store) return;
  const settled = turns.filter((turn) => turn.status !== 'pending').slice(-MAX_TURNS_PER_SESSION);
  if (settled.length === 0) {
    removeStoredSession(store, sessionId);
    return;
  }
  const payload = JSON.stringify(settled);
  const stored = readStoredIndex(store).filter((id) => id !== sessionId);
  for (;;) {
    try {
      store.setItem(STORAGE_PREFIX + sessionId, payload);
      break;
    } catch {
      const evicted = stored.shift();
      if (evicted === undefined) {
        writeStoredIndex(store, stored);
        return;
      }
      removeStoredSession(store, evicted);
    }
  }
  const ids = [...stored, sessionId];
  while (ids.length > MAX_STORED_SESSIONS) {
    const evicted = ids.shift();
    if (evicted !== undefined) removeStoredSession(store, evicted);
  }
  writeStoredIndex(store, ids);
}

function clearStoredThreads(): void {
  const store = storage();
  if (!store) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key && key.startsWith(STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) store.removeItem(key);
  } catch {
    // Ignore storage failures.
  }
}

function touchThread(key: string): void {
  const turns = threads.get(key);
  if (!turns) return;
  // Re-insert so the active session is the most recently used entry.
  threads.delete(key);
  threads.set(key, turns);
}

function storeThread(key: string, turns: SideQuestionTurn[]): void {
  threads.delete(key);
  if (turns.length > 0) threads.set(key, turns);
  persistThread(key, turns);
  while (threads.size > MAX_STORED_SESSIONS) {
    const oldest = threads.keys().next().value;
    if (oldest === undefined) break;
    // Only drop the in-memory copy; persisted sessions rehydrate on return.
    threads.delete(oldest);
  }
}

const EMPTY_TURNS: SideQuestionTurn[] = [];

function activeTurns(): SideQuestionTurn[] {
  return activeKey ? threads.get(activeKey) ?? EMPTY_TURNS : EMPTY_TURNS;
}

/**
 * Settle in-flight turns as cancelled and tell the backend to stop waiting for
 * them. Completed turns stay in the thread so the panel can restore them.
 */
function cancelPending(
  key: string,
  turns: SideQuestionTurn[],
  code: string = SIDE_QUESTION_CANCELLED_CODE,
  error: string = CANCELLED_ERROR,
): SideQuestionTurn[] {
  const pending = turns.filter((turn) => turn.status === 'pending');
  if (pending.length === 0) return turns;
  const cancelled = turns.map((turn) => (turn.status === 'pending'
    ? { ...turn, status: 'error' as const, code, error }
    : turn));
  storeThread(key, cancelled);
  for (const { requestId } of pending) {
    sendBridgeEvent('cancel_side_question', JSON.stringify({ requestId }));
  }
  return cancelled;
}

/** Only an acknowledged backend snapshot can authorize the next question. */
export function bindSideQuestionSession(next: SideQuestionBinding | null): void {
  const identity = getTranscriptIdentity();
  const current = getSideQuestionBinding();

  if (!next) {
    if (activeKey) cancelPending(activeKey, activeTurns());
    const changed = state.open || state.turns.length > 0 || state.focusRequested || activeKey !== null;
    binding = null;
    transcript = identity;
    activeKey = null;
    if (changed) emit(CLOSED_STATE);
    return;
  }

  const sameRuntime = Boolean(current && current.runtimeSessionEpoch === next.runtimeSessionEpoch
    && current.supplierId === next.supplierId);
  if (current && sameRuntime && current.sessionId === next.sessionId) return;

  const previousKey = activeKey;
  const nextKey = sessionKey(next.sessionId, identity);
  const anonKey = sessionKey(null, identity);
  const firstId = next.sessionId !== null && next.sessionId === getTranscriptSnapshot().firstSessionId;
  if (next.sessionId !== null) {
    const anonymousTurns = threads.get(anonKey);
    if (firstId && anonymousTurns && !threads.has(nextKey)) {
      // Assigning the first ID to this transcript carries its anonymous thread over.
      threads.delete(anonKey);
      storeThread(nextKey, anonymousTurns);
    } else if (anonKey !== nextKey) {
      // The transcript now belongs to a named session; its anonymous thread is unreachable.
      threads.delete(anonKey);
    }
    if (!threads.has(nextKey)) {
      // First visit in this webview: restore the session's persisted side thread.
      const stored = loadStoredThread(next.sessionId);
      if (stored.length > 0) storeThread(nextKey, stored);
    }
  }

  // A pending question survives the first-ID promotion: the backend accepts
  // that reply. Any other binding change settles it before switching threads.
  const keepOpen = Boolean(firstId && previousKey === anonKey && state.open);
  // Leaving a thread or re-binding the same session with a new runtime settles
  // its pending turn; the panel reopens on the next /btw with its history.
  if (previousKey && !keepOpen) cancelPending(previousKey, threads.get(previousKey) ?? EMPTY_TURNS);
  activeKey = nextKey;
  transcript = identity;
  binding = next;
  touchThread(nextKey);
  emit({
    open: keepOpen,
    turns: activeTurns(),
    focusRequested: keepOpen ? state.focusRequested : false,
  });
}

export interface SideQuestionHistoryPair {
  question: string;
  response: string;
}

export interface SideQuestionRefusalFallback {
  originalModel?: string;
  fallbackModel?: string;
  content?: string;
}

export type SideQuestionTurnStatus = 'pending' | 'done' | 'error';

export interface SideQuestionTurn {
  id: string;
  requestId: string;
  question: string;
  answer: string | null;
  status: SideQuestionTurnStatus;
  code?: string;
  error?: string;
}

export interface SideQuestionState {
  open: boolean;
  turns: SideQuestionTurn[];
  /** Set when the panel should move focus to its input; consumed by the panel. */
  focusRequested: boolean;
}

export interface SideQuestionResultPayload {
  success?: boolean;
  code?: string;
  requestId?: string;
  response?: string | null;
  refusalFallback?: SideQuestionRefusalFallback;
  error?: string;
}

const CLOSED_STATE: SideQuestionState = { open: false, turns: [], focusRequested: false };

let state: SideQuestionState = CLOSED_STATE;
const listeners = new Set<() => void>();

function emit(next: SideQuestionState): void {
  state = next;
  listeners.forEach((listener) => listener());
}

export function subscribeSideQuestion(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getSideQuestionState(): SideQuestionState {
  return state;
}

export function createSideQuestionRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `btw-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * History sent with the next side question. Only completed turns are included;
 * the main conversation is never read or modified here.
 */
export function getSideQuestionHistory(current: SideQuestionState = state): SideQuestionHistoryPair[] {
  return current.turns
    .filter((turn) => turn.status === 'done' && turn.answer && turn.question)
    .map((turn) => ({ question: turn.question, response: turn.answer as string }));
}

export function startSideQuestionTurn(question: string, requestId: string): void {
  const trimmed = question.trim();
  if (!trimmed || !activeKey) return;
  const turn: SideQuestionTurn = {
    id: requestId,
    requestId,
    question: trimmed,
    answer: null,
    status: 'pending',
  };
  // Reopening /btw continues the active session's thread, so earlier turns are
  // restored in the panel and stay available as follow-up history.
  let previous = activeTurns();
  if (previous.some((entry) => entry.status === 'pending')) {
    // One in-flight side question per session: a newer question replaces the
    // previous pending one instead of racing it.
    previous = cancelPending(activeKey, previous, SIDE_QUESTION_SUPERSEDED_CODE, SUPERSEDED_ERROR);
  }
  const turns = [...previous, turn].slice(-MAX_TURNS_PER_SESSION);
  storeThread(activeKey, turns);
  emit({ open: true, turns, focusRequested: true });
}

export function resolveSideQuestion(requestId: string, payload: SideQuestionResultPayload): void {
  if (!requestId) return;
  for (const [key, turns] of threads) {
    const index = turns.findIndex((turn) => turn.requestId === requestId && turn.status === 'pending');
    if (index === -1) continue;

    const responseText = typeof payload.response === 'string' ? payload.response : null;
    const fallbackContent = payload.refusalFallback?.content;
    const answer = responseText || (typeof fallbackContent === 'string' ? fallbackContent : null);
    const failed = payload.success === false || !answer;

    const updated: SideQuestionTurn = failed
      ? {
        ...turns[index],
        status: 'error',
        code: payload.success === false ? payload.code : 'side_question_no_answer',
        error: payload.error,
      }
      : {
        ...turns[index],
        status: 'done',
        answer,
      };

    const next = turns.slice();
    next[index] = updated;
    storeThread(key, next);
    if (key === activeKey) emit({ ...state, turns: next });
    return;
  }
}

/** Show the panel for the active session, restoring its side-question thread. */
export function openSideQuestion(): boolean {
  if (!activeKey || !getSideQuestionBinding()) return false;
  if (state.open && state.focusRequested) return true;
  emit({ open: true, turns: activeTurns(), focusRequested: true });
  return true;
}

/** Clear the panel's focus request once its input has taken focus. */
export function consumeSideQuestionFocus(): void {
  if (!state.focusRequested) return;
  emit({ ...state, focusRequested: false });
}

/**
 * Hide the panel only. An in-flight question keeps running and its answer
 * lands in the session's thread, so reopening /btw shows it.
 */
export function closeSideQuestion(): void {
  if (!state.open && !state.focusRequested) return;
  emit({ open: false, turns: activeTurns(), focusRequested: false });
}

/** Delete the active session's side-question thread while keeping the panel open. */
export function clearSideQuestionHistory(): void {
  if (!activeKey) return;
  const turns = activeTurns();
  if (turns.length === 0) return;
  const pending = turns.filter((turn) => turn.status === 'pending');
  storeThread(activeKey, []);
  emit({ open: state.open, turns: EMPTY_TURNS, focusRequested: state.open });
  for (const { requestId } of pending) {
    sendBridgeEvent('cancel_side_question', JSON.stringify({ requestId }));
  }
}

/**
 * Test helper: drop all side-question state and listeners' cached snapshot.
 * Pass `keepStorage` to simulate a webview reload while keeping persisted data.
 */
export function resetSideQuestionState(options: { keepStorage?: boolean } = {}): void {
  binding = null;
  transcript = null;
  activeKey = null;
  threads.clear();
  state = CLOSED_STATE;
  if (!options.keepStorage) clearStoredThreads();
  listeners.forEach((listener) => listener());
}
