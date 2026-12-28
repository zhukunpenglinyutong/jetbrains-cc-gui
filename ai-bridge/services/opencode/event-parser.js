import { normalizeSessionId } from '../../utils/marker-protocol.js';
import { extractOpenCodeUsage } from './usage.js';

function firstNonEmptyStr(candidates) {
  for (const value of candidates) {
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return null;
}

function findSessionId(event) {
  // Only the envelope and its part identify this conversation. Tool data can
  // refer to other sessions. An invalid envelope ID must leave the binding alone.
  for (const source of [event, event.part]) {
    if (!source || typeof source !== 'object') continue;
    for (const key of ['sessionID', 'sessionId', 'session_id']) {
      if (Object.hasOwn(source, key)) return normalizeSessionId(source[key]) || null;
    }
  }
  return null;
}

function extractTextDelta(event) {
  const direct = firstNonEmptyStr([
    event?.text,
    event?.delta,
    event?.content,
    event?.data,
    event?.part?.text,
    event?.part?.delta,
    event?.output_text,
  ]);
  if (direct) return direct;

  const message = event?.message;
  if (message && typeof message === 'object') {
    if (typeof message.content === 'string') return message.content;
    if (Array.isArray(message.content)) {
      const joined = message.content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object' && typeof part.text === 'string') return part.text;
          return '';
        })
        .join('');
      if (joined) return joined;
    }
    if (typeof message.text === 'string') return message.text;
  }
  return null;
}

function extractErrorMessage(event) {
  // OpenCode 1.x: { type: 'error', error: { name, data: { message } } }
  return firstNonEmptyStr([
    event?.error?.message,
    event?.error?.data?.message,
    typeof event?.error?.data === 'string' ? event.error.data : null,
    typeof event?.error === 'string' ? event.error : null,
    event?.message,
    event?.data?.message,
    typeof event?.error?.name === 'string' ? event.error.name : null,
  ]);
}

function parseToolArguments(raw) {
  if (raw == null) return {};
  if (typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return { value: String(raw) };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : { value: parsed };
  } catch {
    return { raw };
  }
}

// Unique fallback ids for tool events that carry no id (otherwise all
// id-less calls collapse onto a single 'tool-1' and dedup drops them).
let syntheticToolCounter = 0;
function nextSyntheticToolId() {
  syntheticToolCounter += 1;
  return `opencode-tool-${syntheticToolCounter}`;
}

/**
 * Parse a 1.x structured tool part ({type:"tool", tool, callID,
 * state:{status,input,output,...}}). OpenCode pushes the tool part ONCE with
 * terminal state, so the dispatcher must synthesize the tool_use/tool_result
 * pair from this single event.
 */
function parseToolPart(part, sessionId) {
  const state = part.state && typeof part.state === 'object' ? part.state : null;
  const status = firstNonEmptyStr([
    state?.status,
    part?.status,
  ])?.toLowerCase() || 'started';

  // callID is the model-side tool-call id; part.id is the storage part id.
  // Prefer callID so tool_use/tool_result always pair on one id.
  const toolId = firstNonEmptyStr([
    part?.callID,
    part?.callId,
    part?.call_id,
    part?.toolCallID,
    part?.id,
  ]) || nextSyntheticToolId();

  const toolName = firstNonEmptyStr([
    part?.tool,
    part?.name,
    part?.tool_name,
    state?.name,
  ]) || 'tool';

  const input = state?.input ?? part?.input ?? {};
  const rawOutput = state?.output ?? part?.output;
  const error = firstNonEmptyStr([
    typeof state?.error === 'string' ? state.error : null,
    state?.error?.message,
    typeof part?.error === 'string' ? part.error : null,
    part?.error?.message,
  ]);

  const content = error
    || (typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? ''));

  return {
    kind: 'tool',
    id: toolId,
    name: toolName,
    input: parseToolArguments(input),
    status,
    content,
    isError: status === 'error' || status === 'failed' || Boolean(error),
    sessionId,
  };
}

function parseLegacyTool(event, legacyPart, sessionId) {
  const state = legacyPart?.state && typeof legacyPart.state === 'object' ? legacyPart.state : null;
  const status = firstNonEmptyStr([
    event.status,
    state?.status,
    legacyPart?.status,
  ])?.toLowerCase() || 'started';

  const toolId = firstNonEmptyStr([
    event.tool_id,
    legacyPart?.callID,
    legacyPart?.callId,
    legacyPart?.call_id,
    legacyPart?.toolCallID,
    event.id,
    legacyPart?.id,
    state?.id,
  ]) || nextSyntheticToolId();

  const toolName = firstNonEmptyStr([
    event.name,
    event.tool_name,
    legacyPart?.name,
    legacyPart?.tool_name,
    legacyPart?.tool,
    state?.name,
  ]) || 'tool';

  const input = event.input ?? legacyPart?.input ?? state?.input ?? {};
  const rawOutput = event.output ?? event.result ?? legacyPart?.output ?? state?.output;
  const error = firstNonEmptyStr([
    typeof event.error === 'string' ? event.error : null,
    event.error?.message,
    typeof legacyPart?.error === 'string' ? legacyPart.error : null,
    typeof state?.error === 'string' ? state.error : null,
  ]);

  if (status === 'completed' || status === 'error' || status === 'failed' || rawOutput != null || error) {
    const content = error
      || (typeof rawOutput === 'string' ? rawOutput : JSON.stringify(rawOutput ?? ''));
    const isError = status === 'error' || status === 'failed' || Boolean(error);
    return { kind: 'tool_result', toolCallId: toolId, content, isError, sessionId };
  }
  return {
    kind: 'tool_use',
    id: toolId,
    name: toolName,
    input: parseToolArguments(input),
    sessionId,
  };
}

function parseLegacyEvent(event, lower, part, sessionId) {
  if (lower === 'reasoning_delta' || lower.includes('reasoning') || lower.includes('think')) {
    const text = extractTextDelta(event);
    if (text) return { kind: 'thought', data: text, sessionId };
  }

  if (
    lower === 'text'
    || lower === 'content_delta'
    || lower === 'text_delta'
    || lower === 'output_text_delta'
    || lower === 'assistant_message_delta'
    || lower === 'message_delta'
    || lower === 'assistant_message'
    || lower === 'message'
    || ((lower.includes('delta') || lower.includes('message') || lower.includes('text'))
      && extractTextDelta(event))
  ) {
    const text = extractTextDelta(event);
    if (text) return { kind: 'text', data: text, sessionId };
  }

  if (lower === 'tool_use' || lower === 'tool_call' || lower.includes('tool')) {
    return parseLegacyTool(event, part, sessionId);
  }

  const fallbackUsage = extractOpenCodeUsage(event);
  if (fallbackUsage) {
    return { kind: 'usage', usage: fallbackUsage, sessionId };
  }

  if (sessionId) {
    return { kind: 'session', sessionId };
  }
  return { kind: 'other' };
}

export function parseOpenCodeEvent(line) {
  if (!line || !line.trim()) return { kind: 'other' };
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return { kind: 'other' };
  }
  if (!event || typeof event !== 'object') return { kind: 'other' };

  const sessionId = findSessionId(event);
  const type = typeof event.type === 'string' ? event.type : '';
  const lower = type.toLowerCase();

  if (lower === 'error' || lower.endsWith('.error')) {
    const message = extractErrorMessage(event);
    return message ? { kind: 'error', message, sessionId } : { kind: 'other', sessionId };
  }

  // OpenCode 1.x wraps content in event.part and types it there (text /
  // reasoning / tool / step-finish). part.type is authoritative when present;
  // the legacy top-level matching further down stays as a fallback for older shapes.
  const part = event.part && typeof event.part === 'object' ? event.part : null;
  const partType = typeof part?.type === 'string' ? part.type.toLowerCase() : '';

  if (partType === 'text') {
    const text = typeof part.text === 'string' ? part.text : '';
    return text ? { kind: 'text', data: text, partId: part.id, sessionId } : { kind: 'other', sessionId };
  }
  if (partType === 'reasoning') {
    const text = typeof part.text === 'string' ? part.text : '';
    return text ? { kind: 'thought', data: text, partId: part.id, sessionId } : { kind: 'other', sessionId };
  }
  if (partType === 'tool') {
    return parseToolPart(part, sessionId);
  }
  if (
    partType === 'step-finish'
    || partType === 'step_finish'
    || lower === 'step_finish'
    || lower === 'step-finish'
    || lower === 'usage'
  ) {
    const usage = extractOpenCodeUsage(event);
    if (usage) {
      return { kind: 'usage', usage, sessionId };
    }
    return sessionId ? { kind: 'session', sessionId } : { kind: 'other' };
  }

  return parseLegacyEvent(event, lower, part, sessionId);
}
