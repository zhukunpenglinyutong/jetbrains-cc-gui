/**
 * Devin session history over ACP.
 *
 * Sessions live in Devin's own store, so listing (`session/list`), readback
 * (`session/load`, which replays the conversation as `session/update`
 * notifications) and deletion (`session/delete`) go through a short-lived
 * `devin acp` child.
 */

import { realpathSync } from 'fs';
import { homedir } from 'os';
import { commonCliBinDirs, enrichPathWithBinDirs, resolveDevinCliPath } from '../../utils/cli-path.js';
import { DevinAcpClient, initializeDevin } from './acp-client.js';
import {
  completedCommandEdits,
  contentBlockText,
  mapDevinToolCall,
  mergeToolCall,
  planEntriesToTodos,
  toolResultText,
} from './devin-utils.js';

const REQUEST_TIMEOUT_MS = 60_000;
const MAX_TOOL_RESULT_CHARS = 20_000;

function devinEnv() {
  const env = { ...process.env };
  enrichPathWithBinDirs(env, commonCliBinDirs(process.env.HOME || process.env.USERPROFILE || homedir()));
  return env;
}

function openClient(cwd, onNotification) {
  const client = new DevinAcpClient({ bin: resolveDevinCliPath(), cwd, env: devinEnv(), onNotification });
  client.start();
  return client;
}

function toEpochMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value < 1e12 ? Math.round(value * 1000) : value;
  const parsed = Date.parse(typeof value === 'string' ? value : '');
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The path as given plus its resolved form (Devin records `/private/tmp` for `/tmp`). */
export function cwdVariants(cwd) {
  const variants = [];
  const add = (value) => {
    if (value && !variants.includes(value)) variants.push(value);
  };
  add(cwd);
  try {
    add(realpathSync.native ? realpathSync.native(cwd) : realpathSync(cwd));
  } catch {
    // missing directory: keep the raw path only
  }
  if (cwd && cwd.includes('\\')) add(cwd.replace(/\\/g, '/'));
  return variants;
}

export function mapSessionInfo(session, fallbackCwd) {
  const meta = session?._meta || {};
  const lastTimestamp = toEpochMs(session?.updatedAt) || toEpochMs(meta['cognition.ai/createdAt']);
  return {
    sessionId: session.sessionId,
    title: typeof session.title === 'string' && session.title.trim() ? session.title.trim() : `Devin session ${session.sessionId}`,
    lastTimestamp: lastTimestamp ? new Date(lastTimestamp).toISOString() : undefined,
    cwd: typeof session.cwd === 'string' && session.cwd ? session.cwd : fallbackCwd,
    provider: 'devin',
  };
}

/** ACP reports presence, not message counts or file sizes. Leave unknown totals unset. */
export async function listSessions(cwd, createClient = openClient) {
  const client = createClient(cwd);
  try {
    await initializeDevin(client, { timeoutMs: REQUEST_TIMEOUT_MS });
    const byId = new Map();
    let listError;
    let listed = false;
    for (const variant of cwdVariants(cwd)) {
      let cursor;
      const seen = new Set();
      while (true) {
        const params = { cwd: variant };
        if (cursor) params.cursor = cursor;
        let result;
        try {
          result = await client.request('session/list', params, { timeoutMs: REQUEST_TIMEOUT_MS });
          if (!Array.isArray(result?.sessions)) throw new Error('Invalid Devin session list');
          listed = true;
        } catch (error) {
          if (cursor) throw error;
          listError = error;
          break;
        }
        for (const session of result.sessions) {
          if (session && typeof session.sessionId === 'string' && session.sessionId) {
            byId.set(session.sessionId, session);
          }
        }
        cursor = result.nextCursor;
        if (cursor == null || cursor === '') break;
        if (typeof cursor !== 'string' || seen.has(cursor)) {
          throw new Error('Invalid or repeated Devin history cursor.');
        }
        seen.add(cursor);
      }
    }
    if (!listed && listError) throw listError;
    const sessions = [...byId.values()]
      .filter((session) => session._meta?.['cognition.ai/hasUserMessages'] !== false)
      .map((session) => mapSessionInfo(session, cwd))
      .sort((a, b) => (b.lastTimestamp ?? '').localeCompare(a.lastTimestamp ?? ''));
    return {
      success: true,
      sessions,
      sessionCount: sessions.length,
      provider: 'devin',
    };
  } finally {
    await client.close({ graceMs: 500 });
  }
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max)}\n… (truncated)` : text;
}

function messageId(update) {
  return update.messageId ?? update._meta?.['cognition.ai/eventId'];
}

// Keep image-only turns visible in both the transcript and text exports
// without embedding unbounded base64 data in a history response.
function replayText(content) {
  if (Array.isArray(content)) return content.map(replayText).join('');
  return content?.type === 'image' ? '[Image attachment]' : contentBlockText(content);
}

/**
 * Convert replayed `session/update` payloads into Claude-shaped history
 * messages (`{ type, uuid, timestamp, message: { role, content } }`).
 *
 * @param {object[]} updates the `update` objects in arrival order
 * @param {string} [sessionId] used to build stable uuids
 */
export function buildHistoryMessages(updates, sessionId = 'devin') {
  const messages = [];
  const calls = new Map();
  const toolUses = new Map();
  let open = null;
  let counter = 0;

  const nextUuid = (update, kind) => {
    counter += 1;
    const eventId = messageId(update);
    return `devin-${sessionId}-${eventId != null ? `${eventId}-` : ''}${kind}-${counter}`;
  };
  const timestampOf = (update) => {
    const value = update?._meta?.['cognition.ai/timestamp'];
    return typeof value === 'string' ? value : undefined;
  };
  const push = (type, role, block, update, kind) => {
    const message = {
      type,
      uuid: nextUuid(update, kind),
      message: { role, content: [block] },
    };
    const timestamp = timestampOf(update);
    if (timestamp) message.timestamp = timestamp;
    messages.push(message);
    return message;
  };

  for (const update of Array.isArray(updates) ? updates : []) {
    if (!update || typeof update !== 'object') continue;
    switch (update.sessionUpdate) {
      case 'user_message_chunk':
      case 'agent_message_chunk':
      case 'agent_thought_chunk': {
        const text = replayText(update.content);
        if (!text) break;
        const role = update.sessionUpdate === 'user_message_chunk' ? 'user' : 'assistant';
        const type = update.sessionUpdate === 'agent_thought_chunk' ? 'thinking' : 'text';
        const kind = role === 'user' ? 'user' : type;
        const id = messageId(update);
        if (open?.kind === kind && open.id === id) {
          open.block[type] += text;
        } else {
          const block = { type, [type]: text };
          push(role, role, block, update, kind);
          open = { kind, id, block };
        }
        break;
      }
      case 'tool_call':
      case 'tool_call_update': {
        const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
        if (!id) break;
        open = null;
        const call = mergeToolCall(calls.get(id), update);
        calls.set(id, call);
        if (!toolUses.has(id)) {
          const block = { type: 'tool_use', id, name: 'tool', input: {} };
          push('assistant', 'assistant', block, update, 'tool');
          toolUses.set(id, block);
        }
        if ((call.status === 'completed' || call.status === 'failed') && !call.resultPushed) {
          call.resultPushed = true;
          push('user', 'user', {
            type: 'tool_result',
            tool_use_id: id,
            is_error: call.status === 'failed',
            content: '',
          }, update, 'result');
          for (const edit of completedCommandEdits(call)) {
            push('assistant', 'assistant', { type: 'tool_use', ...edit }, update, 'edit');
            push('user', 'user', {
              type: 'tool_result', tool_use_id: edit.id, content: 'Done', is_error: false,
            }, update, 'edit-result');
          }
        }
        break;
      }
      case 'plan': {
        const todos = planEntriesToTodos(update.entries);
        if (todos.length === 0) break;
        open = null;
        const message = push('assistant', 'assistant', { type: 'tool_use', id: '', name: 'TodoWrite', input: { todos } }, update, 'plan');
        message.message.content[0].id = message.uuid;
        push('user', 'user', { type: 'tool_result', tool_use_id: message.uuid, content: 'Todos updated' }, update, 'plan-result');
        break;
      }
      default:
        break;
    }
  }

  // Tool payloads (diffs, output) can arrive after the call itself: fill the
  // cards in once every update has been merged.
  for (const [id, block] of toolUses) {
    const call = calls.get(id);
    const { name, input } = mapDevinToolCall(call);
    block.name = name;
    block.input = input;
  }
  for (const message of messages) {
    const block = message.message.content[0];
    if (block.type === 'tool_result' && block.content === '') {
      const call = calls.get(block.tool_use_id);
      block.content = truncate(call ? toolResultText(call) : '', MAX_TOOL_RESULT_CHARS);
    }
  }
  return messages;
}

/** Replay one session and return its Claude-shaped messages. */
export async function getSessionMessages(sessionId, cwd) {
  const updates = [];
  let collecting = true;
  const client = openClient(cwd, (method, params) => {
    if (!collecting || method !== 'session/update') return;
    if (params?.sessionId && params.sessionId !== sessionId) return;
    if (params?.update) updates.push(params.update);
  });
  try {
    await initializeDevin(client, { timeoutMs: REQUEST_TIMEOUT_MS });
    let lastError;
    for (const variant of cwdVariants(cwd)) {
      try {
        await client.request('session/load', { sessionId, cwd: variant, mcpServers: [] }, { timeoutMs: REQUEST_TIMEOUT_MS * 2 });
        lastError = undefined;
        break;
      } catch (error) {
        lastError = error;
        updates.length = 0;
      }
    }
    if (lastError) throw lastError;
    collecting = false;
    return buildHistoryMessages(updates, sessionId);
  } finally {
    await client.close({ graceMs: 500 });
  }
}

/** Delete a session from Devin's store. */
export async function deleteSession(sessionId, cwd) {
  const client = openClient(cwd || homedir());
  try {
    await initializeDevin(client, { timeoutMs: REQUEST_TIMEOUT_MS });
    await client.request('session/delete', { sessionId }, { timeoutMs: REQUEST_TIMEOUT_MS });
    return { success: true, sessionId, provider: 'devin' };
  } catch (error) {
    return { success: false, sessionId, provider: 'devin', error: error?.message || String(error) };
  } finally {
    await client.close({ graceMs: 500 });
  }
}
