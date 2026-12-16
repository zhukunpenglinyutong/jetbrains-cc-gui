/**
 * Side question (/btw) panel state.
 *
 * Kept outside the main messages state on purpose: side questions and their
 * answers never enter the conversation transcript or the main loading state.
 * Uses an external store so the bridge callback, the message sender, and the
 * floating panel can share it without prop drilling.
 */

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
  error?: string;
}

export interface SideQuestionState {
  open: boolean;
  turns: SideQuestionTurn[];
}

export interface SideQuestionResultPayload {
  success?: boolean;
  requestId?: string;
  response?: string | null;
  refusalFallback?: SideQuestionRefusalFallback;
  error?: string;
}

const CLOSED_STATE: SideQuestionState = { open: false, turns: [] };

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
  if (!trimmed) return;
  const turn: SideQuestionTurn = {
    id: requestId,
    requestId,
    question: trimmed,
    answer: null,
    status: 'pending',
  };
  // A closed panel starts a fresh side conversation; a follow-up from the open
  // panel keeps the side-only history.
  emit(state.open
    ? { open: true, turns: [...state.turns, turn] }
    : { open: true, turns: [turn] });
}

export function resolveSideQuestion(requestId: string, payload: SideQuestionResultPayload): void {
  if (!requestId) return;
  const index = state.turns.findIndex((turn) => turn.requestId === requestId && turn.status === 'pending');
  if (index === -1) return;

  const responseText = typeof payload.response === 'string' ? payload.response : null;
  const fallbackContent = payload.refusalFallback?.content;
  const answer = responseText || (typeof fallbackContent === 'string' ? fallbackContent : null);
  const failed = payload.success === false || !answer;

  const updated: SideQuestionTurn = failed
    ? {
      ...state.turns[index],
      status: 'error',
      error: payload.success === false
        ? (payload.error || 'Side question failed')
        : 'No answer received. Try again, or ask in the main conversation.',
    }
    : {
      ...state.turns[index],
      status: 'done',
      answer,
    };

  const turns = state.turns.slice();
  turns[index] = updated;
  emit({ ...state, turns });
}

export function failSideQuestion(requestId: string, error: string): void {
  resolveSideQuestion(requestId, { success: false, error });
}

export function closeSideQuestion(): void {
  if (!state.open && state.turns.length === 0) return;
  emit(CLOSED_STATE);
}

/** Test helper: drop all side-question state and listeners' cached snapshot. */
export function resetSideQuestionState(): void {
  state = CLOSED_STATE;
  listeners.forEach((listener) => listener());
}
