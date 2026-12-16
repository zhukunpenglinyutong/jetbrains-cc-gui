import { sendBridgeEvent } from './bridge';
import {
  createSideQuestionRequestId,
  failSideQuestion,
  getSideQuestionHistory,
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
 * Open the side-question panel with a pending turn and ask the backend.
 * Never touches the main message list or loading state. Each call starts a new
 * side-only turn; follow-ups carry the completed turns as history.
 */
export function submitSideQuestion(question: string, model?: string): boolean {
  const trimmed = question.trim();
  if (!trimmed) return false;
  const requestId = createSideQuestionRequestId();
  const payload = JSON.stringify({
    question: trimmed,
    history: getSideQuestionHistory(),
    requestId,
    ...(model ? { model } : {}),
  });
  startSideQuestionTurn(trimmed, requestId);
  const sent = sendBridgeEvent('ask_side_question', payload);
  if (!sent) {
    failSideQuestion(requestId, 'Bridge is not available right now');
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
  } catch {
    // Malformed payloads are ignored; the pending turn stays visible until closed.
  }
}
