/**
 * Side question (/btw) panel state.
 *
 * Kept outside the main messages state on purpose: side questions and their
 * answers never enter the conversation transcript or the main loading state.
 * Uses an external store so the bridge callback, the message sender, and the
 * floating panel can share it without prop drilling.
 *
 * Each chat session keeps its own side-question thread, and each thread is
 * scoped to the Claude supplier that produced it: switching suppliers in the
 * same session never forwards or reveals another supplier's private side
 * questions. Closing the panel only hides it, so the previous questions and
 * answers are restored the next time /btw is used in the same session (bare
 * /btw reopens the panel with that thread). The panel's clear action is the
 * explicit way to drop a session's side-question history.
 */

import { sendBridgeEvent } from './bridge';
import { getTranscriptIdentity, getTranscriptSnapshot } from './sessionTransitionState';

interface SideQuestionBinding {
  sessionId: string | null;
  runtimeSessionEpoch: string;
  supplierId: string | null;
}

interface SideQuestionThread {
  turns: SideQuestionTurn[];
  supplierId: string | null;
  runtimeSessionEpoch: string;
}

interface StoredThreadEntry {
  turns: SideQuestionTurn[];
}

/** Persisted threads of one session, keyed by supplier scope. */
type StoredSessionRecord = Record<string, StoredThreadEntry>;

const MAX_STORED_SESSIONS = 24;
const MAX_TURNS_PER_SESSION = 50;
/** Upper bound for one session's serialized side-question record. */
const MAX_STORED_THREAD_CHARS = 128 * 1024;
/** Upper bound for the side-only history sent with the next question. */
const MAX_HISTORY_CHARS = 128 * 1024;
const CANCELLED_ERROR = 'Side question cancelled.';
const SUPERSEDED_ERROR = 'Replaced by your next question.';
const STORAGE_PREFIX = 'ccgui:side-question:v1:';
const STORAGE_INDEX_KEY = `${STORAGE_PREFIX}index`;

export const SIDE_QUESTION_CANCELLED_CODE = 'side_question_cancelled';
export const SIDE_QUESTION_SUPERSEDED_CODE = 'side_question_superseded';

let binding: SideQuestionBinding | null = null;
let transcript: string | null = null;
let activeKey: string | null = null;
const threads = new Map<string, SideQuestionThread>();

export function getSideQuestionBinding(): SideQuestionBinding | null {
  return transcript === getTranscriptIdentity() ? binding : null;
}

function supplierScope(supplierId: string | null): string {
  return supplierId ?? '';
}

/**
 * Session IDs own persisted threads; anonymous chats use their transcript
 * identity. The supplier scope keeps each supplier's side thread separate even
 * within the same chat session.
 */
function makeThreadKey(sessionId: string | null, identity: string, supplierId: string | null): string {
  return sessionId !== null
    ? `session:${encodeURIComponent(sessionId)}:${encodeURIComponent(supplierScope(supplierId))}`
    : `anon:${identity}:${encodeURIComponent(supplierScope(supplierId))}`;
}

function parseSessionThreadKey(key: string): { sessionId: string; supplierId: string | null } | null {
  if (!key.startsWith('session:')) return null;
  const rest = key.slice('session:'.length);
  const separator = rest.indexOf(':');
  if (separator === -1) return null;
  try {
    const sessionId = decodeURIComponent(rest.slice(0, separator));
    const supplier = decodeURIComponent(rest.slice(separator + 1));
    return { sessionId, supplierId: supplier ? supplier : null };
  } catch {
    return null;
  }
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

function parseStoredTurnEntries(parsed: unknown): SideQuestionTurn[] {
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
}

function readStoredSessionRecord(store: Storage, sessionId: string): StoredSessionRecord {
  try {
    const raw = store.getItem(STORAGE_PREFIX + sessionId);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      // Older builds stored a flat turn array without a supplier scope.
      const turns = parseStoredTurnEntries(parsed);
      return turns.length > 0 ? { '': { turns } } : {};
    }
    if (!parsed || typeof parsed !== 'object') return {};
    const record: StoredSessionRecord = {};
    for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Record<string, unknown>;
      const turns = parseStoredTurnEntries(entry.turns);
      if (turns.length === 0) continue;
      record[scope] = { turns };
    }
    return record;
  } catch {
    return {};
  }
}

function loadStoredThread(sessionId: string, supplierId: string | null): SideQuestionTurn[] {
  const store = storage();
  if (!store) return [];
  const record = readStoredSessionRecord(store, sessionId);
  const scoped = record[supplierScope(supplierId)];
  if (scoped) return scoped.turns;
  // Builds before supplier scoping stored one flat array per session. Adopt it
  // for the first supplier that loads the session; the next write migrates it.
  const scopes = Object.keys(record);
  return scopes.length === 1 && scopes[0] === '' ? record[''].turns : [];
}

/**
 * Trim the serialized record to the storage budget. The scope being written is
 * trimmed first, so saving one supplier never rewrites another supplier's
 * persisted thread; other scopes are only trimmed when the record was already
 * over budget. Oldest turns are dropped first and a single oversized turn keeps
 * a prefix of its answer. Returns whether anything had to be trimmed.
 */
function boundStoredRecord(
  record: StoredSessionRecord,
  targetScope: string,
): { record: StoredSessionRecord; trimmed: boolean } {
  const bounded: StoredSessionRecord = {};
  for (const [scope, entry] of Object.entries(record)) {
    bounded[scope] = { turns: entry.turns.slice(-MAX_TURNS_PER_SESSION) };
  }
  let trimmed = Object.values(record).some((entry) => entry.turns.length > MAX_TURNS_PER_SESSION);
  const serializedLength = () => JSON.stringify(bounded).length;
  while (serializedLength() > MAX_STORED_THREAD_CHARS) {
    trimmed = true;
    let scope: string | null = targetScope in bounded ? targetScope : null;
    if (scope === null) {
      let largestSize = -1;
      for (const [candidate, entry] of Object.entries(bounded)) {
        const size = JSON.stringify(entry).length;
        if (size > largestSize) {
          largestSize = size;
          scope = candidate;
        }
      }
    }
    if (scope === null) break;
    const entry = bounded[scope];
    if (entry.turns.length > 1) {
      entry.turns = entry.turns.slice(1);
      continue;
    }
    const turn = entry.turns[0];
    if (!turn) {
      delete bounded[scope];
      continue;
    }
    if (turn.status !== 'done') {
      // Error turns carry no answer, so there is nothing left to trim.
      delete bounded[scope];
      continue;
    }
    const withoutAnswer = JSON.stringify({
      ...bounded,
      [scope]: { turns: [{ ...turn, answer: '' }] },
    }).length;
    if (withoutAnswer > MAX_STORED_THREAD_CHARS) {
      delete bounded[scope];
      continue;
    }
    const originalAnswer = turn.answer ?? '';
    let lo = 0;
    let hi = originalAnswer.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      entry.turns = [{ ...turn, answer: originalAnswer.slice(0, mid) }];
      if (serializedLength() <= MAX_STORED_THREAD_CHARS) lo = mid;
      else hi = mid - 1;
    }
    if (lo === 0) {
      // An empty answer is dropped by the parser on reload; do not store it.
      delete bounded[scope];
      continue;
    }
    entry.turns = [{ ...turn, answer: originalAnswer.slice(0, lo) }];
  }
  return { record: bounded, trimmed };
}

function trySetItem(store: Storage, key: string, value: string): boolean {
  try {
    store.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Write one bounded session payload. A payload that had to be trimmed falls
 * back to memory when quota still rejects it instead of evicting other saved
 * threads. Normal payloads evict the oldest saved sessions only when quota
 * demands it; if the payload still cannot fit, the evicted sessions are
 * restored and this thread stays in memory only.
 */
function writeStoredSessionPayload(
  store: Storage,
  sessionId: string,
  payload: string,
  allowEviction: boolean,
): void {
  const key = STORAGE_PREFIX + sessionId;
  const evictedIds: string[] = [];
  if (!trySetItem(store, key, payload)) {
    if (!allowEviction) return;
    const candidates = readStoredIndex(store).filter((id) => id !== sessionId);
    const evicted: Array<{ id: string; raw: string }> = [];
    let written = false;
    for (const id of candidates) {
      let raw: string | null = null;
      try {
        raw = store.getItem(STORAGE_PREFIX + id);
      } catch {
        raw = null;
      }
      try {
        store.removeItem(STORAGE_PREFIX + id);
      } catch {
        // Ignore storage failures.
      }
      evictedIds.push(id);
      if (raw !== null) evicted.push({ id, raw });
      if (trySetItem(store, key, payload)) {
        written = true;
        break;
      }
    }
    if (!written) {
      for (const item of evicted) trySetItem(store, STORAGE_PREFIX + item.id, item.raw);
      return;
    }
  }
  const evicted = new Set(evictedIds);
  const ids = [...readStoredIndex(store).filter((id) => id !== sessionId && !evicted.has(id)), sessionId];
  while (ids.length > MAX_STORED_SESSIONS) {
    const oldest = ids.shift();
    if (oldest !== undefined) removeStoredSession(store, oldest);
  }
  writeStoredIndex(store, ids);
}

function writeBoundedSessionRecord(
  store: Storage,
  sessionId: string,
  record: StoredSessionRecord,
  targetScope: string,
): void {
  const { record: bounded, trimmed } = boundStoredRecord(record, targetScope);
  if (Object.keys(bounded).length === 0) {
    removeStoredSession(store, sessionId);
    return;
  }
  writeStoredSessionPayload(store, sessionId, JSON.stringify(bounded), !trimmed);
}

/**
 * Persist the settled turns of a named session so a webview reload can restore
 * the thread. Pending turns are never written; a reload drops them like the
 * VS Code side-question panel does.
 */
function persistThread(key: string, turns: SideQuestionTurn[]): void {
  const parsedKey = parseSessionThreadKey(key);
  const store = storage();
  if (!parsedKey || !store) return;
  const { sessionId, supplierId } = parsedKey;
  const scope = supplierScope(supplierId);
  const record = readStoredSessionRecord(store, sessionId);
  const hasLegacy = scope !== '' && '' in record;
  const settled = turns.filter((turn) => turn.status !== 'pending').slice(-MAX_TURNS_PER_SESSION);
  if (settled.length === 0) {
    if (!(scope in record) && !hasLegacy) return;
    delete record[scope];
    if (hasLegacy) delete record[''];
    if (Object.keys(record).length === 0) {
      removeStoredSession(store, sessionId);
      return;
    }
    writeBoundedSessionRecord(store, sessionId, record, scope);
    return;
  }
  const existing = record[scope];
  if (existing && !hasLegacy && JSON.stringify(existing.turns) === JSON.stringify(settled)) return;
  // A legacy flat record was adopted by the first scoped read; drop it now
  // that the same turns are stored under the active supplier scope.
  if (hasLegacy) delete record[''];
  record[scope] = { turns: settled };
  writeBoundedSessionRecord(store, sessionId, record, scope);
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
  const thread = threads.get(key);
  if (!thread) return;
  // Re-insert so the active session is the most recently used entry.
  threads.delete(key);
  threads.set(key, thread);
}

function storeThread(
  key: string,
  turns: SideQuestionTurn[],
  meta?: { supplierId: string | null; runtimeSessionEpoch: string },
): void {
  const existing = threads.get(key);
  const parsedKey = parseSessionThreadKey(key);
  const supplierId = meta ? meta.supplierId : existing?.supplierId ?? parsedKey?.supplierId ?? null;
  const runtimeSessionEpoch = meta ? meta.runtimeSessionEpoch : existing?.runtimeSessionEpoch ?? '';
  threads.delete(key);
  if (turns.length > 0) {
    threads.set(key, {
      turns,
      supplierId: supplierScope(supplierId) ? supplierId : null,
      runtimeSessionEpoch,
    });
  }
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
  return activeKey ? threads.get(activeKey)?.turns ?? EMPTY_TURNS : EMPTY_TURNS;
}

/**
 * Settle in-flight turns as cancelled and tell the backend to stop waiting for
 * them. Completed turns stay in the thread so the panel can restore them.
 */
function cancelPending(key: string, turns: SideQuestionTurn[]): SideQuestionTurn[] {
  const pending = turns.filter((turn) => turn.status === 'pending');
  if (pending.length === 0) return turns;
  const cancelled = turns.map((turn) => (turn.status === 'pending'
    ? { ...turn, status: 'error' as const, code: SIDE_QUESTION_CANCELLED_CODE, error: CANCELLED_ERROR }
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
  const anonPrefix = `anon:${identity}:`;
  // Anonymous threads from an earlier transcript identity are unreachable;
  // cancel any pending work and drop them so they cannot occupy the memory cap.
  for (const [key, thread] of [...threads]) {
    if (!key.startsWith('anon:') || key.startsWith(anonPrefix)) continue;
    cancelPending(key, thread.turns);
    threads.delete(key);
  }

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
  const nextKey = makeThreadKey(next.sessionId, identity, next.supplierId);
  const firstId = next.sessionId !== null && next.sessionId === getTranscriptSnapshot().firstSessionId;
  let carriedAnonymousKey: string | null = null;

  if (next.sessionId !== null) {
    // Once the transcript gets a named session ID its anonymous threads are
    // unreachable. Only the first ID under the same supplier and runtime epoch
    // may carry its thread over; anything else is cancelled and dropped.
    const matchingAnonKey = makeThreadKey(null, identity, next.supplierId);
    for (const [key, thread] of [...threads]) {
      if (!key.startsWith(anonPrefix)) continue;
      const carry = firstId
        && key === matchingAnonKey
        && !threads.has(nextKey)
        && supplierScope(thread.supplierId) === supplierScope(next.supplierId)
        && thread.runtimeSessionEpoch === next.runtimeSessionEpoch;
      if (carry) {
        threads.delete(key);
        storeThread(nextKey, thread.turns, {
          supplierId: next.supplierId,
          runtimeSessionEpoch: next.runtimeSessionEpoch,
        });
        carriedAnonymousKey = key;
      } else {
        cancelPending(key, thread.turns);
        threads.delete(key);
      }
    }
    if (!threads.has(nextKey)) {
      // First visit in this webview: restore the session's persisted side thread
      // for this supplier only.
      const stored = loadStoredThread(next.sessionId, next.supplierId);
      if (stored.length > 0) {
        storeThread(nextKey, stored, {
          supplierId: next.supplierId,
          runtimeSessionEpoch: next.runtimeSessionEpoch,
        });
      }
    }
  }

  const carried = carriedAnonymousKey !== null;
  // A pending question survives the first-ID promotion only when the supplier
  // and runtime epoch still match. Any other binding change settles it before
  // switching threads.
  const keepOpen = Boolean(carried && previousKey === carriedAnonymousKey && state.open);
  const nextThread = threads.get(nextKey);
  if (nextThread) nextThread.runtimeSessionEpoch = next.runtimeSessionEpoch;
  // Leaving a thread or re-binding the same session with a new runtime settles
  // its pending turn; the panel reopens on the next /btw with its history.
  if (previousKey && !keepOpen) {
    const previous = threads.get(previousKey);
    if (previous) cancelPending(previousKey, previous.turns);
  }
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

/**
 * Remove the side-question threads of confirmed-deleted chat sessions from
 * memory and storage. Sessions that failed to delete are simply not passed in.
 */
export function deleteSideQuestionThreads(sessionIds: readonly string[]): void {
  const ids = new Set(sessionIds.filter((id): id is string => typeof id === 'string' && id.length > 0));
  if (ids.size === 0) return;
  const activeSessionId = activeKey ? parseSessionThreadKey(activeKey)?.sessionId ?? null : null;
  if (activeSessionId !== null && ids.has(activeSessionId)) {
    bindSideQuestionSession(null);
  }
  for (const [key, thread] of [...threads]) {
    const parsed = parseSessionThreadKey(key);
    if (!parsed || !ids.has(parsed.sessionId)) continue;
    for (const turn of thread.turns) {
      if (turn.status === 'pending') {
        sendBridgeEvent('cancel_side_question', JSON.stringify({ requestId: turn.requestId }));
      }
    }
    threads.delete(key);
  }
  const store = storage();
  if (store) {
    for (const id of ids) removeStoredSession(store, id);
  }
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
 * History sent with the next side question. Only completed turns of the active
 * session's thread (which is scoped to the active supplier) are included; the
 * main conversation is never read or modified here.
 */
export function getSideQuestionHistory(current: SideQuestionState = state): SideQuestionHistoryPair[] {
  const pairs = current.turns
    .filter((turn) => turn.status === 'done' && turn.answer && turn.question)
    .map((turn) => ({ question: turn.question, response: turn.answer as string }));
  // Bound the payload sent with the next question: keep the newest exchanges
  // that fit, trimming the newest response if it alone exceeds the budget.
  let budget = MAX_HISTORY_CHARS;
  const kept: SideQuestionHistoryPair[] = [];
  for (let i = pairs.length - 1; i >= 0; i -= 1) {
    const pair = pairs[i];
    const overhead = pair.question.length + 32;
    if (overhead >= budget) break;
    const room = budget - overhead;
    if (pair.response.length > room) {
      kept.unshift({ question: pair.question, response: pair.response.slice(0, room) });
      break;
    }
    kept.unshift(pair);
    budget -= overhead + pair.response.length;
  }
  return kept;
}

export function startSideQuestionTurn(question: string, requestId: string): void {
  const trimmed = question.trim();
  if (!trimmed || !activeKey) return;
  const activeBinding = getSideQuestionBinding();
  const turn: SideQuestionTurn = {
    id: requestId,
    requestId,
    question: trimmed,
    answer: null,
    status: 'pending',
  };
  // Reopening /btw continues the active session's thread, so earlier turns are
  // restored in the panel and stay available as follow-up history. One
  // in-flight side question per session: a newer question replaces the
  // previous pending one instead of racing it, settled in a single store pass.
  const supersededIds: string[] = [];
  const previous = activeTurns().map((entry) => {
    if (entry.status !== 'pending') return entry;
    supersededIds.push(entry.requestId);
    return { ...entry, status: 'error' as const, code: SIDE_QUESTION_SUPERSEDED_CODE, error: SUPERSEDED_ERROR };
  });
  const turns = [...previous, turn].slice(-MAX_TURNS_PER_SESSION);
  storeThread(activeKey, turns, activeBinding ? {
    supplierId: activeBinding.supplierId,
    runtimeSessionEpoch: activeBinding.runtimeSessionEpoch,
  } : undefined);
  emit({ open: true, turns, focusRequested: true });
  for (const supersededId of supersededIds) {
    sendBridgeEvent('cancel_side_question', JSON.stringify({ requestId: supersededId }));
  }
}

export function resolveSideQuestion(requestId: string, payload: SideQuestionResultPayload): void {
  if (!requestId) return;
  for (const [key, thread] of threads) {
    const turns = thread.turns;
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
  const sessionId = parseSessionThreadKey(activeKey)?.sessionId ?? null;
  const keys = sessionId === null
    ? [activeKey]
    : [...threads.keys()].filter((key) => parseSessionThreadKey(key)?.sessionId === sessionId);
  if (!keys.includes(activeKey)) keys.push(activeKey);
  const pendingIds: string[] = [];
  let cleared = false;
  for (const key of keys) {
    const thread = threads.get(key);
    if (!thread) continue;
    if (thread.turns.length > 0) cleared = true;
    for (const turn of thread.turns) {
      if (turn.status === 'pending') pendingIds.push(turn.requestId);
    }
    threads.delete(key);
  }
  if (!cleared) return;
  // Clear every supplier scope of this chat, not just the active one: the
  // user asked to forget the session's side-question history.
  const store = storage();
  if (sessionId !== null && store) removeStoredSession(store, sessionId);
  emit({ open: state.open, turns: EMPTY_TURNS, focusRequested: state.open });
  for (const requestId of pendingIds) {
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
