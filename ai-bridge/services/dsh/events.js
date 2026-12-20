/**
 * DSH mux WebSocket → projected turn events (ported from
 * desktop-cc-gui engine/dsh/events.rs), plus the approval / question bridge
 * that settles host-minted requests through the plugin's permission IPC.
 */

import { requestPermissionFromJava, requestAskUserQuestionAnswers } from '../../permission-ipc.js';
import { DshWebSocket } from './ws-client.js';

const FAILURE_TURN_END_KINDS = new Set(['cancelled', 'aborted', 'error', 'failed']);
const GOAL_PHASES = new Set(['active', 'paused', 'blocked', 'complete', 'completed']);

/** Raw mux frames may arrive bare or wrapped in a `server-request` envelope. */
export function unwrapMuxEnvelope(raw) {
  if (!raw || typeof raw !== 'object') {
    return { frame: {}, rpcId: null };
  }
  const rpcId = typeof raw.rpcId === 'string' && raw.rpcId ? raw.rpcId : null;
  if (raw.type === 'server-request') {
    const frame = raw.payload && typeof raw.payload === 'object' ? raw.payload : {};
    return { frame, rpcId };
  }
  return { frame: raw, rpcId };
}

export function peekMuxSessionId(raw) {
  if (!raw || typeof raw !== 'object') {
    return '';
  }
  const direct = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  if (direct) {
    return direct;
  }
  const payload = raw.payload && typeof raw.payload === 'object' ? raw.payload : null;
  if (payload && typeof payload.sessionId === 'string') {
    return payload.sessionId;
  }
  return '';
}

function asString(value) {
  return typeof value === 'string' ? value : '';
}

function intField(value, keys) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  for (const key of keys) {
    const raw = value[key];
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return Math.trunc(raw);
    }
  }
  return null;
}

function extractContentText(block) {
  if (!block || typeof block !== 'object') {
    return '';
  }
  const text = asString(block.text).trim();
  if (text) {
    return text;
  }
  const content = block.content;
  if (typeof content === 'string') {
    return content.trim();
  }
  if (Array.isArray(content)) {
    const parts = [];
    for (const entry of content) {
      if (typeof entry === 'string' && entry.trim()) {
        parts.push(entry);
      } else if (entry && typeof entry === 'object' && asString(entry.text).trim()) {
        parts.push(entry.text);
      }
    }
    return parts.join('\n').trim();
  }
  return '';
}

function extractToolResultOutput(data) {
  const message = data && typeof data === 'object' ? data.message : null;
  const blocks = message && Array.isArray(message.content) ? message.content : null;
  if (blocks && blocks.length > 0) {
    const text = extractContentText(blocks[0]);
    if (text) {
      return text;
    }
    return blocks[0];
  }
  return message ?? null;
}

function parseCompleteJsonObject(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
  } catch {
    // partial fragment — not projectable
  }
  return null;
}

/** Normalize DSH tool arguments (raw model JSON string) into an object when possible. */
export function normalizeDshToolArguments(value) {
  if (value == null) {
    return {};
  }
  if (typeof value === 'object') {
    return value;
  }
  if (typeof value !== 'string') {
    return { value: String(value) };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object') {
      return parsed;
    }
    return { value: parsed };
  } catch {
    return { raw: trimmed };
  }
}

function projectStreamChunk(data) {
  const chunk = data && typeof data === 'object' && data.chunk && typeof data.chunk === 'object'
    ? data.chunk
    : data;
  if (!chunk || typeof chunk !== 'object') {
    return [];
  }
  switch (asString(chunk.type)) {
    case 'text-delta': {
      const text = asString(chunk.text);
      return text ? [{ kind: 'text-delta', text }] : [];
    }
    case 'reasoning-delta': {
      const text = asString(chunk.text);
      return text ? [{ kind: 'reasoning-delta', text }] : [];
    }
    case 'usage': {
      const usage = chunk.usage && typeof chunk.usage === 'object' ? chunk.usage : chunk;
      return [{
        kind: 'usage',
        inputTokens: intField(usage, ['uncachedInputTokens', 'inputTokens', 'input']),
        outputTokens: intField(usage, ['outputTokens', 'output']),
        cachedTokens: intField(usage, ['cacheReadTokens', 'cachedTokens']),
      }];
    }
    default:
      return [];
  }
}

function turnEndFailure(data) {
  const kind = asString(data && data.reason && data.reason.kind) || 'error';
  const failure = data && data.reason && typeof data.reason === 'object' ? data.reason.error : null;
  const code = failure && asString(failure.code).trim() ? asString(failure.code).trim() : null;
  const message = failure && asString(failure.message).trim() ? asString(failure.message).trim() : null;
  return {
    error: message || code || kind,
    code: code || kind,
  };
}

function projectSessionEvent(event) {
  if (!event || typeof event !== 'object') {
    return [];
  }
  const type = asString(event.type);
  const data = event.data && typeof event.data === 'object' ? event.data : {};
  switch (type) {
    case 'turn/start':
      return [{ kind: 'turn-start' }];
    case 'turn/end': {
      const kind = asString(data.reason && data.reason.kind) || 'completed';
      if (FAILURE_TURN_END_KINDS.has(kind)) {
        const failure = turnEndFailure(data);
        return [{ kind: 'turn-error', error: failure.error, code: failure.code }];
      }
      return [{ kind: 'turn-completed', result: data }];
    }
    case 'assistant/chunk':
      return projectStreamChunk(data);
    // `assistant/message` is the complete snapshot; live text already arrived
    // as chunk deltas. Re-emitting would duplicate the bubble.
    case 'assistant/message':
      return [];
    case 'tool/call': {
      const toolId = asString(data.id) || asString(data.callId) || asString(data.toolCallId);
      const toolName = asString(data.name) || 'tool';
      return [{
        kind: 'tool-call',
        toolId,
        toolName,
        input: normalizeDshToolArguments(data.arguments ?? data.args),
      }];
    }
    case 'tool/result': {
      const message = data.message && typeof data.message === 'object' ? data.message : null;
      const source = message && message.source && typeof message.source === 'object' ? message.source : null;
      const firstBlock = message && Array.isArray(message.content) && message.content.length > 0
        ? message.content[0]
        : null;
      const toolId =
        asString(data.id) ||
        asString(data.callId) ||
        asString(data.toolCallId) ||
        (source ? asString(source.callId) : '') ||
        (firstBlock ? asString(firstBlock.toolCallId) : '');
      let output = data.result ?? data.output ?? extractToolResultOutput(data);
      let isError = message?.isError === true || data.isError === true || data.is_error === true;
      if (data.error) {
        isError = true;
        if (typeof data.error === 'string') {
          output = data.error;
        } else if (typeof data.error === 'object') {
          output = asString(data.error.message) || asString(data.error.code) || JSON.stringify(data.error);
        }
      } else if (firstBlock && firstBlock.isError === true) {
        isError = true;
        const text = extractContentText(firstBlock);
        if (text) {
          output = text;
        }
      }
      return [{
        kind: 'tool-result',
        toolId,
        toolName: asString(data.name) || null,
        output,
        isError,
      }];
    }
    case 'user/message': {
      const source = data.source && typeof data.source === 'object' ? data.source : null;
      const sourceKind = source ? asString(source.kind).toLowerCase() : '';
      if (sourceKind === 'goal') {
        const text = asString(data.text) ||
          (Array.isArray(data.content)
            ? data.content.map((block) => (block && asString(block.text)) || '').join('')
            : '');
        return text.trim() ? [{ kind: 'goal-injection', text }] : [];
      }
      return [];
    }
    case 'goal/change':
      return [{ kind: 'goal-change', data }];
    default:
      return [];
  }
}

function projectSessionProjection(frame) {
  const key = asString(frame.key);
  const value = frame.value && typeof frame.value === 'object' ? frame.value : {};
  if (key === 'tokenUsage') {
    return [{
      kind: 'usage',
      inputTokens: intField(value, ['uncachedInputTokens', 'inputTokens', 'input']),
      outputTokens: intField(value, ['outputTokens', 'output']),
      cachedTokens: intField(value, ['cacheReadTokens', 'cachedTokens']),
    }];
  }
  return [];
}

/**
 * Project one process-local assistant frame from a modern `session/follow`
 * stream (`{type:'assistant-stream', frame}`). Only `chunk` carries payload;
 * `start`/`end` are lifecycle bookends the marker protocol has no use for.
 */
export function projectAssistantStreamFrame(frame) {
  if (!frame || typeof frame !== 'object') {
    return [];
  }
  switch (asString(frame.type)) {
    case 'chunk':
      return projectStreamChunk({ chunk: frame.chunk });
    default:
      return [];
  }
}

/**
 * Project one `session/follow` frame (modern host) into turn events.
 * Durable events carry the same `{type, data}` envelope the legacy mux emitted,
 * so `projectSessionEvent` is reused as-is; the opening `snapshot` is skipped
 * on purpose — it replays history the plugin loads through its own reader, and
 * re-emitting it would duplicate the transcript.
 */
export function projectFollowFrame(value) {
  if (!value || typeof value !== 'object') {
    return [];
  }
  switch (asString(value.type)) {
    case 'event':
      return projectSessionEvent(value.event);
    case 'assistant-stream':
      return projectAssistantStreamFrame(value.frame);
    case 'snapshot':
    default:
      return [];
  }
}

/**
 * Project one mux frame into turn events.
 * frameType: frame.type (e.g. "session/event" / "approval/requested").
 */
export function projectMuxFrame(frameType, frame, rpcId) {
  switch (frameType) {
    case 'session/event': {
      const event = frame.event && typeof frame.event === 'object' ? frame.event : frame;
      return projectSessionEvent(event);
    }
    case 'session/projection':
      return projectSessionProjection(frame);
    case 'approval/requested': {
      if (!rpcId) {
        return [];
      }
      const payload = frame.payload && typeof frame.payload === 'object' ? frame.payload : {};
      const approvalId = asString(frame.approvalId) || asString(payload.approvalId);
      if (!approvalId) {
        return [];
      }
      return [{
        kind: 'approval-request',
        rpcId,
        approvalId,
        toolName:
          asString(frame.toolName) ||
          asString(frame.tool) ||
          asString(payload.toolName) ||
          asString(payload.tool) ||
          'dsh-tool',
        message:
          asString(frame.reason) ||
          asString(payload.reason) ||
          asString(payload.message) ||
          '',
        input: frame,
      }];
    }
    case 'question/requested': {
      if (!rpcId) {
        return [];
      }
      const questions = Array.isArray(frame.questions)
        ? frame.questions
        : Array.isArray(frame.payload)
          ? frame.payload
          : [];
      return [{ kind: 'question-request', rpcId, questions }];
    }
    default:
      return [];
  }
}

/**
 * Project one `$events` frame (modern host) into a bridge instruction.
 *
 * The modern host forwards only a small allowlist of Cordis events, and the
 * two that need an answer arrive as waterfalls carrying their own `eventId`;
 * the reply must also quote the `clientId` learned from the opening `ready`
 * frame, which is regenerated on every reconnect.
 *
 * @returns {{kind:'ready',clientId:string}
 *   | {kind:'approval-request',eventId:string,request:object}
 *   | {kind:'question-request',eventId:string,request:object}
 *   | {kind:'cancel',eventId:string}
 *   | null}
 */
export function projectRemoteEventFrame(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  switch (asString(value.type)) {
    case 'ready': {
      const clientId = asString(value.clientId);
      return clientId ? { kind: 'ready', clientId } : null;
    }
    case 'waterfall': {
      const eventId = asString(value.eventId);
      if (!eventId) {
        return null;
      }
      const request = value.request && typeof value.request === 'object' ? value.request : {};
      const event = asString(value.event);
      // The host scopes a forwarded waterfall to the Agent that raised it, and a
      // DSH agent id IS its session id (host: "agent and its session share one
      // id, 1:1, same axis"), so the frame names the session it belongs to.
      const agentId = asString(value.agentId);
      if (event === 'approval/request') {
        return { kind: 'approval-request', eventId, agentId, request };
      }
      if (event === 'user-questions/request') {
        return { kind: 'question-request', eventId, agentId, request };
      }
      return null;
    }
    case 'cancel': {
      const eventId = asString(value.eventId);
      return eventId ? { kind: 'cancel', eventId } : null;
    }
    default:
      return null;
  }
}

/**
 * Whether a forwarded `$events` waterfall belongs to the session this bridge is
 * serving.
 *
 * The host broadcasts every forwarded waterfall to every `$events` client, so a
 * turn that answers whatever arrives pops someone else's dialog: a question —
 * or an approval — raised by another IDE tab, or by the user's own `dsh web`
 * session, would land in this window, and whoever answers first settles the
 * waterfall for everyone. The frame's `agentId` is the raising Agent's id,
 * which is the session id, so ownership is a plain id comparison.
 *
 * A frame without `agentId` (older host) is accepted, as before.
 *
 * @param {string} agentId - session an incoming waterfall belongs to.
 * @param {string} sessionId - session this turn is serving.
 * @returns {boolean} whether this turn may answer it.
 */
export function waterfallBelongsToSession(agentId, sessionId) {
  const owner = asString(agentId);
  if (!owner) {
    return true;
  }
  return owner === asString(sessionId);
}

/** Tool name of an `approval/request` waterfall payload. */
function approvalToolName(request) {
  return asString(request && request.toolName) || 'dsh-tool';
}

/** Reason / summary of an `approval/request` waterfall payload. */
function approvalReason(request) {
  const explicit = asString(request && request.reason);
  if (explicit) {
    return explicit;
  }
  return asString(request && request.policy);
}

/** Question rows of a `user-questions/request` waterfall payload. */
function questionRows(request) {
  if (!request || typeof request !== 'object') {
    return [];
  }
  if (Array.isArray(request.questions)) {
    return request.questions;
  }
  return [];
}

/**
 * Goal-aware turn settlement (desktop-cc-gui `apply_dsh_goal_settlement`).
 * While a Goal is `active`, a hop's `turn/end(completed)` must NOT settle the
 * composer turn — the host drives the next hop. Settle on non-active goal
 * phases, failures, or plain turns.
 */
export class DshGoalSettlement {
  #phase = null;
  #awaitingIdle = false;

  /**
   * @param {'turn-start'|'turn-completed'|'turn-error'|'goal-change'} kind
   * @param {object} [data] goal-change payload
   * @returns {'suppress'|'settle'|'continue'}
   */
  feed(kind, data) {
    if (kind === 'goal-change') {
      this.#applyGoalChange(data || {});
      if (this.#awaitingIdle && this.#phase !== 'active') {
        this.#awaitingIdle = false;
        return 'settle';
      }
      return 'continue';
    }
    if (kind === 'turn-start') {
      this.#awaitingIdle = false;
      return 'continue';
    }
    if (kind === 'turn-error') {
      this.#awaitingIdle = false;
      return 'settle';
    }
    if (kind === 'turn-completed') {
      if (this.#phase === 'active') {
        this.#awaitingIdle = true;
        return 'suppress';
      }
      return 'settle';
    }
    return 'continue';
  }

  #applyGoalChange(data) {
    const goal = data.goal && typeof data.goal === 'object' ? data.goal : null;
    const operation = asString(data.operation || (goal && goal.operation)).toLowerCase();
    if (operation === 'clear' || (data.goal === null && 'goal' in data)) {
      this.#phase = null;
      return;
    }
    const rawPhase = asString((goal && goal.phase) || data.phase).toLowerCase();
    if (GOAL_PHASES.has(rawPhase)) {
      this.#phase = rawPhase === 'completed' ? 'complete' : rawPhase;
    }
  }
}

/**
 * Settle a DSH approval request through the plugin's permission dialog.
 * Returns true when the respond RPC succeeded.
 */
export async function bridgeDshApproval(client, event, sessionId, log = () => {}) {
  try {
    const allowed = await requestPermissionFromJava(event.toolName, {
      tool: event.toolName,
      reason: event.message || undefined,
      approvalId: event.approvalId,
      input: event.input,
    });
    await client.respond(event.rpcId, {
      sessionId,
      approvalId: event.approvalId,
      outcome: allowed ? 'allowed-once' : 'rejected',
    });
    log(`[dsh] approval ${event.approvalId} ${allowed ? 'allowed-once' : 'rejected'}`);
    return true;
  } catch (error) {
    log(`[dsh] approval respond failed: ${error.message}`);
    // Best-effort rejection so the host request is not parked until the watchdog.
    try {
      await client.respond(event.rpcId, {
        sessionId,
        approvalId: event.approvalId,
        outcome: 'rejected',
      });
    } catch {
      // secondary failure — the host-side watchdog will settle it
    }
    return false;
  }
}

/**
 * Settle a DSH question request through the plugin's AskUserQuestion dialog.
 */
export async function bridgeDshQuestion(client, event, sessionId, log = () => {}) {
  try {
    const answers = await requestAskUserQuestionAnswers({
      questions: event.questions,
      provider: 'dsh',
    });
    await client.respond(event.rpcId, {
      sessionId,
      answer: { answers: mapQuestionAnswers(answers, event.questions) },
    });
    log('[dsh] question answered');
    return true;
  } catch (error) {
    log(`[dsh] question respond failed: ${error.message}`);
    // Best-effort empty answer so the host request is not parked until the watchdog.
    try {
      await client.respond(event.rpcId, {
        sessionId,
        answer: { answers: [] },
      });
    } catch {
      // secondary failure — the host-side watchdog will settle it
    }
    return false;
  }
}

/** Normalize one question's dialog answer (string | string[]) into labels. */
function answerLabels(value) {
  if (Array.isArray(value)) {
    return value.filter((entry) => typeof entry === 'string' && entry.trim() !== '');
  }
  if (value && typeof value === 'object' && Array.isArray(value.answers)) {
    return value.answers.filter((entry) => typeof entry === 'string' && entry.trim() !== '');
  }
  if (typeof value === 'string' && value.trim() !== '') {
    return [value];
  }
  return [];
}

/** Declared option labels of one question, used to tell choices from free text. */
function optionLabelsOf(question) {
  const options = question && Array.isArray(question.options) ? question.options : [];
  const labels = new Set();
  for (const option of options) {
    if (option && typeof option.label === 'string' && option.label !== '') {
      labels.add(option.label);
    }
  }
  return labels;
}

/**
 * Translate the plugin dialog's answer object into DSH's
 * `AskUserQuestionAnswer` — `{answers:[{id, selected, custom?}]}`.
 *
 * The dialog is shared with Claude, which matches AskUserQuestion answers by
 * question TEXT, so it keys its answer object by the question text and folds a
 * typed "Other" answer into the label list
 * (`webview/src/components/AskUserQuestionDialog/answerState.ts`).
 *
 * DSH is not Claude: `AskUserQuestionItem.id` is a caller-declared id "echoed
 * in the answer", and free text travels in `custom` — for a single-select
 * question a custom answer replaces the choice, so `selected` must then be
 * empty. Forwarding the dialog's text keys verbatim meant the asking model got
 * answers under ids it never issued: it could not tell which answer belonged to
 * which question, so the answer read as "no valid reply" and users fell back to
 * answering in the DSH Web UI.
 *
 * Questions the dialog left unanswered are reported as `{id, selected: []}`,
 * mirroring the shipped Web client, so a multi-question batch stays complete.
 *
 * @param {object|null} answers - dialog answer object, keyed by question text.
 * @param {Array} [questions] - the `user-questions/request` rows that were asked.
 * @returns {Array<{id:string, selected:string[], custom?:string}>}
 */
export function mapQuestionAnswers(answers, questions) {
  if (!answers || typeof answers !== 'object') {
    return [];
  }
  const entries = Object.entries(answers);
  if (entries.length === 0) {
    // Cancelled dialog: the host must see "no answers" — a batch of skipped
    // items would instead read as "every question was declined".
    return [];
  }
  const rows = Array.isArray(questions) ? questions : [];
  const byText = new Map(entries);
  const lookup = (text) => (byText.has(text) ? byText.get(text) : byText.get(text.trim()));

  const mapped = [];
  let matched = 0;
  for (const question of rows) {
    const id = asString(question && question.id);
    const text = asString(question && question.question);
    if (!id || !text) {
      continue;
    }
    if (!byText.has(text) && !byText.has(text.trim())) {
      mapped.push({ id, selected: [] });
      continue;
    }
    matched += 1;
    const labels = answerLabels(lookup(text));
    const optionLabels = optionLabelsOf(question);
    const selected = labels.filter((label) => optionLabels.has(label));
    // A label the question never offered is the dialog's "Other" free text.
    const custom = labels.filter((label) => !optionLabels.has(label)).join('\n').trim();
    const multiSelect = question.multiSelect === true;
    const item = { id, selected: custom && !multiSelect ? [] : selected };
    if (custom) {
      item.custom = custom;
    }
    mapped.push(item);
  }
  if (matched === 0) {
    // Nothing matched the question rows (legacy host, or a non-DSH shape):
    // deliver the dialog's own keys rather than dropping the answer.
    return entries.map(([id, value]) => ({ id, selected: answerLabels(value) }));
  }
  return mapped;
}

/** How long a waterfall may wait for the `$events` stream's per-generation id. */
const CLIENT_ID_WAIT_MS = 3_000;
const CLIENT_ID_POLL_MS = 50;

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Resolve the per-generation `$events` client id that a waterfall answer must
 * quote.
 *
 * The host routes an answer by `clientId` + `eventId`, and `clientId` is minted
 * per stream generation by the opening `ready` frame. A waterfall normally
 * arrives after that frame, but a reconnect (or a request replayed into a fresh
 * generation) can deliver one before it — and an answer posted with a stale or
 * missing id is rejected by the host. Waiting briefly here means a dialog is
 * only ever shown when its answer can actually be posted; the previous
 * behaviour prompted the user and then silently dropped the answer. The id is
 * re-resolved once more when the user answers: a reconnect during the minutes
 * a dialog sits open mints a fresh id, so the id is always read as late as
 * possible.
 *
 * @param {string|Function} source - a client id, or a getter for the live value.
 * @returns {Promise<string|null>} the id, or null when none arrived in time.
 */
async function resolveClientId(source) {
  const read = typeof source === 'function' ? source : () => source;
  const deadline = Date.now() + CLIENT_ID_WAIT_MS;
  for (;;) {
    const value = read();
    if (typeof value === 'string' && value) {
      return value;
    }
    if (Date.now() >= deadline) {
      return null;
    }
    await sleep(CLIENT_ID_POLL_MS);
  }
}

/**
 * Settle one modern waterfall frame. `$events/result` accepts only
 * `{kind, value?}` — a stray key makes the whole answer invalid, which tears
 * down the host's event generation instead of merely failing the request.
 */
async function answerWaterfall(client, clientId, eventId, value, log) {
  if (!clientId) {
    log('[dsh] dropping a waterfall answer: the $events stream reported no clientId');
    return false;
  }
  await client.answerRemoteEvent(clientId, eventId, value);
  return true;
}

/**
 * Settle a modern `approval/request` waterfall. The decision is the bare
 * `ApprovalOutcome` string — `'allowed-once'` is the only granting value.
 *
 * `isWithdrawn` reports a host-side `cancel` for this eventId: a withdrawn
 * waterfall must neither prompt the user nor be answered, because the host's
 * event generation that would consume the answer is already gone.
 *
 * @param {string|Function} clientId - id, or getter for the live `$events` id.
 */
export async function bridgeModernApproval(client, clientId, event, log = () => {}, isWithdrawn = () => false) {
  const request = event && event.request && typeof event.request === 'object' ? event.request : {};
  const toolName = approvalToolName(request);
  if (isWithdrawn()) {
    log(`[dsh] approval ${event.eventId} withdrawn before prompting`);
    return false;
  }
  const resolvedClientId = await resolveClientId(clientId);
  if (!resolvedClientId) {
    log(
      `[dsh] approval ${event.eventId} dropped: the $events stream reported no clientId `
      + `within ${CLIENT_ID_WAIT_MS}ms, so the answer could not be posted`
    );
    return false;
  }
  if (isWithdrawn()) {
    log(`[dsh] approval ${event.eventId} withdrawn before prompting`);
    return false;
  }
  try {
    const allowed = await requestPermissionFromJava(toolName, {
      tool: toolName,
      reason: approvalReason(request) || undefined,
      approvalId: event.eventId,
      input: request,
    });
    if (isWithdrawn()) {
      log(`[dsh] approval ${event.eventId} withdrawn; the answer is not posted`);
      return false;
    }
    const answered = await answerWaterfall(
      client,
      // Re-resolve at answer time: a reconnect while the dialog was open mints
      // a new per-generation id, and the host rejects an answer quoting the
      // stale one. Returns immediately when the id is already present.
      await resolveClientId(clientId),
      event.eventId,
      allowed ? 'allowed-once' : 'rejected',
      log
    );
    if (answered) {
      log(`[dsh] approval ${event.eventId} ${allowed ? 'allowed-once' : 'rejected'}`);
    }
    return answered;
  } catch (error) {
    log(`[dsh] approval answer failed: ${error.message}`);
    try {
      await answerWaterfall(client, await resolveClientId(clientId), event.eventId, 'rejected', log);
    } catch {
      // Secondary failure: the host keeps the request pending until the turn
      // is aborted — there is no host-side watchdog for a waterfall.
    }
    return false;
  }
}

/**
 * Settle a modern `user-questions/request` waterfall with the
 * `{answers:[{id, selected, custom?}]}` shape the asker's output schema requires.
 *
 * @param {string|Function} clientId - id, or getter for the live `$events` id.
 */
export async function bridgeModernQuestion(client, clientId, event, log = () => {}, isWithdrawn = () => false) {
  const questions = questionRows(event && event.request);
  if (isWithdrawn()) {
    log(`[dsh] question ${event.eventId} withdrawn before prompting`);
    return false;
  }
  const resolvedClientId = await resolveClientId(clientId);
  if (!resolvedClientId) {
    log(
      `[dsh] question ${event.eventId} dropped: the $events stream reported no clientId `
      + `within ${CLIENT_ID_WAIT_MS}ms, so the answer could not be posted`
    );
    return false;
  }
  if (isWithdrawn()) {
    log(`[dsh] question ${event.eventId} withdrawn before prompting`);
    return false;
  }
  try {
    const answers = await requestAskUserQuestionAnswers({ questions, provider: 'dsh' });
    if (isWithdrawn()) {
      log(`[dsh] question ${event.eventId} withdrawn; the answer is not posted`);
      return false;
    }
    const answered = await answerWaterfall(client, await resolveClientId(clientId), event.eventId, {
      answers: mapQuestionAnswers(answers, questions),
    }, log);
    if (answered) {
      log('[dsh] question answered');
    }
    return answered;
  } catch (error) {
    log(`[dsh] question answer failed: ${error.message}`);
    try {
      // Fresh resolution here as well: `clientId` is a live getter, never the
      // id itself, so posting it raw would send a function as the address.
      await answerWaterfall(client, await resolveClientId(clientId), event.eventId, { answers: [] }, log);
    } catch {
      // Secondary failure — see bridgeModernApproval.
    }
    return false;
  }
}

/**
 * Mux WebSocket lifecycle with reconnect. Delivers unwrapped frames to
 * `onFrame(frame, rpcId, raw)`.
 */
export class DshMuxConnection {
  #url;
  #onFrame;
  #log;
  #ws = null;
  #stopped = false;
  #retry = 0;
  #retryTimer = null;
  #openListeners = [];

  constructor(url, onFrame, log = () => {}) {
    this.#url = url;
    this.#onFrame = onFrame;
    this.#log = log;
  }

  connect() {
    if (this.#stopped) {
      return;
    }
    const ws = new DshWebSocket();
    this.#ws = ws;
    ws.on('error', (error) => {
      this.#log(`[dsh] mux error: ${error.message}`);
    });
    ws.on('open', () => {
      this.#retry = 0;
      this.#log(`[dsh] mux connected ${this.#url}`);
      const listeners = this.#openListeners.splice(0);
      for (const listener of listeners) {
        listener();
      }
    });
    ws.on('message', (text) => {
      let raw;
      try {
        raw = JSON.parse(text);
      } catch {
        return;
      }
      const { frame, rpcId } = unwrapMuxEnvelope(raw);
      try {
        this.#onFrame(frame, rpcId, raw);
      } catch (error) {
        this.#log(`[dsh] mux frame handler threw: ${error.message}`);
      }
    });
    ws.on('close', () => {
      if (this.#stopped) {
        return;
      }
      this.#retry += 1;
      const delay = Math.min(10_000, 500 * 2 ** Math.max(0, this.#retry - 1));
      this.#retryTimer = setTimeout(() => {
        this.#retryTimer = null;
        this.connect();
      }, delay);
    });
    ws.connect(this.#url);
  }

  /** Resolve once the socket is open (or immediately if already open). */
  whenOpen() {
    if (this.#ws && this.#ws.isOpen) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      this.#openListeners.push(resolve);
    });
  }

  close() {
    this.#stopped = true;
    // Drop a pending reconnect so a one-shot bridge process exits promptly.
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = null;
    }
    this.#openListeners.splice(0).forEach((resolve) => resolve());
    if (this.#ws) {
      this.#ws.close();
      this.#ws = null;
    }
  }
}
