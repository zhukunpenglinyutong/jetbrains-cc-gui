import { reasoningEffortPayload } from '../components/ChatInputBox/reasoningUtils';
import { getSessionTransitionPending } from './sessionTransitionState';
import { sendBridgeEvent } from './bridge';
import {
  createSideQuestionRequestId,
  getSideQuestionBinding,
  getSideQuestionHistory,
  openSideQuestion,
  resolveSideQuestion,
  startSideQuestionTurn,
} from './sideQuestionStore';

const SIDE_QUESTION_COMMAND = '/btw';
const SIDE_QUESTION_PREFIX = /^\/btw(?=\s|$)/i;

/**
 * Parse `/btw <question>` (case-insensitive, only when `/btw` is the whole
 * command token). Returns null for any other input so normal messages and
 * commands are untouched.
 */
export function parseSideQuestionCommand(text: string): { question: string } | null {
  const trimmed = text.trim();
  if (!SIDE_QUESTION_PREFIX.test(trimmed)) return null;
  return { question: trimmed.slice(SIDE_QUESTION_COMMAND.length).trim() };
}

/** Whether the submission is the plugin-handled `/btw` command. */
export function isLocalSideQuestionCommand(text: string): boolean {
  return parseSideQuestionCommand(text) !== null;
}

/**
 * Open the side-question panel for the active session without asking a new
 * question. Bare `/btw` uses this to bring back the previous side thread.
 */
export function openSideQuestionPanel(): boolean {
  return openSideQuestion();
}

/**
 * Open the side-question panel with a pending turn and ask the backend.
 * Never touches the main message list or loading state. Each call starts a new
 * side-only turn; follow-ups carry the completed turns as history.
 */
export function submitSideQuestion(question: string, model?: string): boolean {
  const trimmed = question.trim();
  const binding = getSideQuestionBinding();
  if (!trimmed || !binding || getSessionTransitionPending()) return false;
  const requestId = createSideQuestionRequestId();
  const payload = JSON.stringify({
    ...binding,
    question: trimmed,
    history: getSideQuestionHistory().slice(-50),
    requestId,
    ...(model ? { model } : {}),
    ...reasoningEffortPayload('claude', model),
  });
  startSideQuestionTurn(trimmed, requestId);
  const sent = sendBridgeEvent('ask_side_question', payload);
  if (!sent) {
    resolveSideQuestion(requestId, { success: false, code: 'daemon_unavailable' });
  }
  return sent;
}

export function handleSideQuestionResult(json: string): void {
  try {
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object') return;
    const requestId = typeof parsed.requestId === 'string' ? parsed.requestId : '';
    if (!requestId) return;
    resolveSideQuestion(requestId, parsed);
    if (parsed.code === 'side_question_stale') window.dispatchEvent(new Event('session-suppliers-refresh'));
  } catch {
    // Malformed payloads are ignored; the pending turn stays visible until closed.
  }
}
