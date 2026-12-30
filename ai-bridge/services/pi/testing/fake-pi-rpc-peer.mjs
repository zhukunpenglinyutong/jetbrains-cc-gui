/**
 * Small controllable PI RPC peer for persistent service tests.
 *
 * It intentionally writes raw JSONL using JSON.stringify so U+2028/U+2029 in
 * message deltas stay literal, matching PI's documented framing behavior.
 */

import { StringDecoder } from 'node:string_decoder';

import { appendFileSync, writeFileSync } from 'node:fs';

const version = process.env.FAKE_PI_VERSION || '1.10.0';
function record(text) {
  if (process.env.FAKE_PI_MODEL_LOG) appendFileSync(process.env.FAKE_PI_MODEL_LOG, JSON.stringify(text) + '\n');
}
if (process.argv.includes('--version')) {
  console.log(version);
  process.exit(0);
}
if (process.argv.includes('--print')) {
  record('print:' + process.argv.at(-1));
  process.exit(0);
}
let consumed = false;
let lateInputs = [];
let sessionId = process.env.FAKE_PI_SESSION_ID
  || (process.argv.includes('--session') ? process.argv[process.argv.indexOf('--session') + 1] : '')
  || 'fake-session-1';
let active = false;
let queue = [];
let assistantStarted = false;
let delayedSteer = null;
let simulateNewTurnOnSteerState = false;
let rewriteQueuedSteers = false;

function send(record) {
  process.stdout.write(JSON.stringify(record) + '\n');
}

function respond(id, command, data, success = true, error) {
  send({
    type: 'response',
    ...(id ? { id } : {}),
    command,
    success,
    ...(data !== undefined ? { data } : {}),
    ...(error ? { error } : {}),
  });
}

function startAssistant() {
  if (assistantStarted) return;
  assistantStarted = true;
  send({ type: 'message_start', message: { role: 'assistant', content: [] } });
}

function settle(aborted = false) {
  active = false;
  queue = [];
  assistantStarted = false;
  send({ type: 'queue_update', steering: [], followUp: [] });
  send({ type: 'agent_settled', aborted });
}

function finishAssistantMessage(text, stopReason = 'stop', errorMessage) {
  startAssistant();
  if (text) {
    send({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: text },
    });
  }
  send({
    type: 'message_end',
    message: {
      role: 'assistant',
      content: text ? [{ type: 'text', text }] : [],
      stopReason,
      ...(errorMessage ? { errorMessage } : {}),
      usage: { input: 10, output: 5, totalTokens: 15 },
    },
  });
}

function finishAssistant(text) {
  finishAssistantMessage(text);
  settle(false);
}

function handlePrompt(command) {
  const text = typeof command.message === 'string' ? command.message : '';
  if (text === 'SWITCH_SESSION_B') sessionId = 'fake-session-b';
  if (text === 'DELAY_FIRST_USER') {
    record(text);
    active = true;
    respond(command.id, 'prompt', { disposition: 'started' });
    setTimeout(() => {
      if (process.env.FAKE_PI_SESSION_FILE) writeFileSync(process.env.FAKE_PI_SESSION_FILE, text);
      send({ type: 'message_start', message: { role: 'user', content: text } });
      send({ type: 'message_end', message: { role: 'user', content: text } });
      finishAssistant('done');
    }, 300);
    return;
  }
  if (text === 'HANDLED_ASYNC_MODEL') {
    respond(command.id, 'prompt', { disposition: 'handled' });
    setTimeout(() => {
      active = true;
      record('extension model request');
      send({ type: 'message_start', message: { role: 'user', content: 'extension model request' } });
      send({ type: 'message_end', message: { role: 'user', content: 'extension model request' } });
      finishAssistant('extension result');
    }, 100);
    return;
  }
  if (text === 'DELAY_PROMPT') {
    // Keep the input hook alive during graceful shutdown.
    process.on('SIGTERM', () => {});
    process.stdin.removeAllListeners('end');
    setTimeout(() => {
      record(text);
      if (process.env.FAKE_PI_SESSION_FILE) writeFileSync(process.env.FAKE_PI_SESSION_FILE, text);
    }, 350);
    return;
  }
  if (text === 'LOCAL_ONLY') {
    respond(command.id, 'prompt', { disposition: 'handled' });
    return;
  }
  if (text === 'UNSAVED_USER') {
    active = true;
    respond(command.id, 'prompt', { disposition: 'started' });
    send({ type: 'message_start', message: { role: 'user', content: text } });
    send({ type: 'message_end', message: { role: 'user', content: text } });
    finishAssistant('done');
    return;
  }
  if (text === 'COMPACT_RECOVER' || text === 'COMPACT_THEN_FAIL') {
    active = true;
    record(text);
    respond(command.id, 'prompt', { disposition: 'started' });
    send({ type: 'message_start', message: { role: 'user', content: text } });
    send({ type: 'message_end', message: { role: 'user', content: text } });
    startAssistant();
    finishAssistantMessage('', 'error', 'context window exceeded');
    finishAssistantMessage('OK 5');
    if (text === 'COMPACT_THEN_FAIL') {
      finishAssistantMessage('', 'error', 'provider still unavailable');
    }
    settle(false);
    return;
  }
  record(text);
  lateInputs.forEach(record);
  if (text === 'HANDLED') {
    respond(command.id, 'prompt', { disposition: 'handled' });
    send({ type: 'agent_settled', aborted: false });
    return;
  }

  active = true;
  respond(command.id, 'prompt', { disposition: 'started' });
  if (process.env.FAKE_PI_SESSION_FILE) writeFileSync(process.env.FAKE_PI_SESSION_FILE, text);
  const initialText = text.includes('EXPANDED_PROMPT')
    ? 'expanded prompt from template'
    : text;
  send({ type: 'message_start', message: { role: 'user', content: initialText } });
  send({ type: 'message_end', message: { role: 'user', content: initialText } });
  startAssistant();

  if (text === 'INCOMPLETE_ASSISTANT') {
    settle(false);
    return;
  }

  if (text.includes('EXTENSION_UI')) {
    send({
      type: 'extension_ui_request',
      id: 'ext-1',
      method: 'confirm',
      title: 'Allow?',
      message: 'Fake extension confirmation',
    });
    return;
  }

  if (text.includes('WAIT_FOR_STEER')
      || text.includes('KEEP_QUEUED')
      || text.includes('EXPANDED_PROMPT')
      || text.includes('REWRITE_CONSUME')
      || text.includes('HANDLED_STEER')
      || text.includes('CRASH_AFTER_STEER')
      || text.includes('CRASH_ON_STEER')
      || text.includes('STEER_AFTER_SETTLE')) {
    if (text.includes('STEER_AFTER_SETTLE')) simulateNewTurnOnSteerState = true;
    if (text.includes('REWRITE_CONSUME')) rewriteQueuedSteers = true;
    send({
      type: 'message_update',
      assistantMessageEvent: { type: 'text_delta', delta: 'working' },
    });
    return;
  }

  if (text.includes('UNICODE_SEPARATOR')) {
    finishAssistant('left\u2028middle\u2029right');
    return;
  }

  finishAssistant('done');
}

function handleSteer(command) {
  if (!active) {
    respond(command.id, 'steer', undefined, false, 'not streaming');
    return;
  }
  const text = typeof command.message === 'string' ? command.message : '';
  if (text === 'CLEAR_EMPTY_STEER') {
    respond(command.id, 'steer', { disposition: 'queued' });
    return;
  }
  if (text.includes('HANDLED_STEER')) {
    respond(command.id, 'steer', { disposition: 'handled' });
    setTimeout(() => finishAssistant('done'), 10);
    return;
  }
  if (text === 'DELAY_STOP' || text === 'DELAY_END') {
    if (text === 'DELAY_END') finishAssistant('done');
    setTimeout(() => {
      lateInputs.push(text);
      respond(command.id, 'steer', { disposition: 'queued' });
    }, 120);
    return;
  }
  if (text === 'identical' && !consumed) {
    consumed = true;
    respond(command.id, 'steer', { disposition: 'handled' });
    return;
  }
  const queuedText = rewriteQueuedSteers
    ? (text === 'short' ? 'expanded' : text === 'expanded' ? 'other' : text)
    : text;
  queue.push(queuedText);
  send({ type: 'queue_update', steering: queue.slice(), followUp: [] });
  if (text.includes('CRASH_ON_STEER')) {
    setTimeout(() => process.exit(1), 20);
    return;
  }
  if (text.includes('SLOW_STEER')) {
    delayedSteer = command;
    return;
  }
  if (text.includes('TIMEOUT_STEER')) return;
  respond(command.id, 'steer', { disposition: 'queued' });

  if (rewriteQueuedSteers) {
    if (queue.length >= 2) {
      setTimeout(() => {
        const consumed = queue.shift();
        send({ type: 'queue_update', steering: queue.slice(), followUp: [] });
        record(consumed);
        send({ type: 'message_start', message: { role: 'user', content: consumed } });
        send({ type: 'message_end', message: { role: 'user', content: consumed } });
      }, 20);
    }
    return;
  }
  if (text.includes('KEEP_QUEUED')) return;
  if (text === 'FLUSH') {
    queue.forEach(record);
    for (const content of queue) send({ type: 'message_start', message: { role: 'user', content } });
    finishAssistant('done');
    return;
  }
  if (text === 'END_RETRY') {
    send({ type: 'agent_end' });
    setTimeout(() => finishAssistant('retried'), 50);
    return;
  }
  if (text.includes('CRASH_AFTER_STEER')) {
    setTimeout(() => process.exit(1), 20);
    return;
  }
  if (text.includes('NO_FOLD')) {
    setTimeout(() => finishAssistant('done'), 20);
    return;
  }

  setTimeout(() => {
    record(queuedText);
    queue = queue.filter((entry) => entry !== queuedText);
    send({ type: 'queue_update', steering: queue.slice(), followUp: [] });
    send({ type: 'message_start', message: { role: 'user', content: queuedText } });
    send({ type: 'message_end', message: { role: 'user', content: queuedText } });
    send({
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'steered' }],
        stopReason: 'stop',
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
    });
    settle(false);
  }, 20);
}

function handleCommand(command) {
  if (!command || typeof command !== 'object') return;

  if (command.type === 'extension_ui_response') {
    finishAssistant(`extension-cancelled=${command.cancelled === true}`);
    return;
  }

  switch (command.type) {
    case 'get_state': {
      if (process.env.FAKE_PI_START_ERROR) {
        console.error('Session not found: /private/test.jsonl example-sensitive-detail');
        process.exit(1);
      }
      const race = active && simulateNewTurnOnSteerState;
      if (race) simulateNewTurnOnSteerState = false;
      respond(command.id, 'get_state', {
        sessionId,
        isStreaming: active || race,
        messageCount: active ? 2 : 1,
        pendingMessageCount: queue.length,
        sessionFile: process.env.FAKE_PI_SESSION_FILE || '',
      });
      if (race) {
        finishAssistant('done');
        active = true;
      }
      break;
    }
    case 'prompt':
      handlePrompt(command);
      break;
    case 'steer':
      handleSteer(command);
      break;
    case 'clear_queue': {
      const steering = queue.slice();
      queue = [];
      respond(command.id, 'clear_queue', { steering, followUp: [] });
      send({ type: 'queue_update', steering: [], followUp: [] });
      if (delayedSteer) {
        const commandToRespond = delayedSteer;
        delayedSteer = null;
        setTimeout(() => {
          respond(commandToRespond.id, 'steer', { disposition: 'queued' });
        }, 20);
      }
      break;
    }
    case 'abort':
      settle(true);
      respond(command.id, 'abort', {});
      break;
    default:
      respond(command.id, command.type || 'unknown', undefined, false, 'unsupported command');
      break;
  }
}

let buffer = '';
const decoder = new StringDecoder('utf8');
process.stdin.on('data', (chunk) => {
  buffer += decoder.write(chunk);
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    let line = buffer.slice(0, newline);
    buffer = buffer.slice(newline + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let command;
    try {
      command = JSON.parse(line);
    } catch {
      continue;
    }
    handleCommand(command);
  }
});
process.stdin.on('end', () => process.exit(0));
