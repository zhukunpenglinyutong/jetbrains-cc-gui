import {
  codexAbortTurnPersistent,
  codexGetCapabilities,
  codexReleaseThreadPersistent,
  codexResetRuntimePersistent,
  codexRespondInteractionPersistent,
  codexRespondInteractionErrorPersistent,
  codexSessionKey,
  codexSteerPersistent,
  codexUpdateSettingsPersistent,
} from '../services/codex/persistent-codex-service.js';

// The daemon FIFO precedes the service's own FIFO. Track each request from
// arrival so a bypass control can claim it even before a runtime exists.
export function trackCodexCommand(request, { codexCommands }) {
  if (!['codex.send', 'codex.executePlan', 'codex.compact', 'codex.review', 'codex.preconnect'].includes(request.method)) {
    return null;
  }
  const command = {
    id: request.id,
    method: request.method,
    sessionKey: codexSessionKey(request.params),
    started: false,
  };
  codexCommands.add(command);
  return command;
}

function cancelQueuedCommand(command, { codexCommands, writeRawLine }) {
  codexCommands.delete(command);
  writeRawLine({
    id: command.id, done: true, success: false, aborted: true, result: { outcome: 'cancelled' },
  });
}

export function cancelQueuedCodexCommands(context, sessionKey) {
  for (const command of context.codexCommands) {
    if (command.started || (sessionKey !== undefined && command.sessionKey !== sessionKey)) continue;
    cancelQueuedCommand(command, context);
  }
}

export function dispatchCodexControl(request, context) {
  switch (request.method) {
    case 'codex.steer':
      steer(request, context);
      return true;
    case 'codex.getCapabilities':
      getCapabilities(request, context);
      return true;
    case 'codex.respondInteraction':
    case 'codex.respondInteractionError':
      respondInteraction(request, context);
      return true;
    case 'codex.abortTurn':
      abortTurn(request, context);
      return true;
    case 'codex.resetRuntime':
      if (request.params?.dispose) cancelQueuedCodexCommands(context, codexSessionKey(request.params));
      runControl(request, codexResetRuntimePersistent, context);
      return true;
    case 'codex.releaseThread': {
      const key = codexSessionKey(request.params);
      if (request.params?.onlyIfIdle === true) {
        if ([...context.codexCommands].some(command => command.sessionKey === key)) {
          context.writeRawLine({
            id: request.id || '0', done: true, success: false, code: 'SESSION_RUNNING',
            error: 'Codex session has pending work and cannot be deleted',
          });
          return true;
        }
      } else {
        cancelQueuedCodexCommands(context, key);
      }
      runControl(request, codexReleaseThreadPersistent, context);
      return true;
    }
    // Settings updates also bypass the queue: they become effective before a
    // later FIFO operation and never mutate an active native turn in place.
    case 'codex.updateSettings':
      runControl(request, codexUpdateSettingsPersistent, context);
      return true;
    default:
      return false;
  }
}

// Codex steer/capability probes use the same bypass contract as Claude:
// no activeRequestId ownership, one explicit done line, no stdout pollution.
function steer(request, { writeRawLine, writeError }) {
  const steerId = request.id || '0';
  const params = request.params || {};
  Promise.resolve()
    .then(() => codexSteerPersistent(params))
    .then((result) => writeRawLine({
      id: steerId,
      done: true,
      success: true,
      result,
    }))
    .catch((e) => {
      writeError(`[daemon] codex.steer error: ${e.message}\n`, 'utf8');
      writeRawLine({
        id: steerId,
        done: true,
        success: false,
        result: {
          accepted: false,
          steerId: params.steerId,
          reason: e?.code || e?.message || String(e),
        },
      });
    });
}

function getCapabilities(request, { writeRawLine, writeError }) {
  const capId = request.id || '0';
  const params = request.params || {};
  try {
    writeRawLine({
      id: capId,
      done: true,
      success: true,
      result: codexGetCapabilities(params),
    });
  } catch (e) {
    writeError(`[daemon] codex.getCapabilities error: ${e.message}\n`, 'utf8');
    writeRawLine({
      id: capId,
      done: true,
      success: false,
      error: e?.message || String(e),
    });
  }
}

// Codex interaction replies must reach the peer while a codex.send is
// still pending — queueing behind it would deadlock the approval (R1).
// These run immediately and emit their own done signal; they never touch
// activeRequestId.
function respondInteraction(request, { writeRawLine, writeError }) {
  const replyId = request.id || '0';
  const handler = request.method === 'codex.respondInteraction'
    ? codexRespondInteractionPersistent
    : codexRespondInteractionErrorPersistent;
  Promise.resolve().then(() => handler(request.params || {}))
    .then((result) => writeRawLine({ id: replyId, done: true, success: true, result }))
    .catch((e) => {
      writeError('[daemon] codex interaction reply error: ' + (e.message || String(e)) + '\n');
      // The code lets the host tell "answer again" from "this can no longer be delivered".
      writeRawLine({
        id: replyId,
        done: true,
        success: false,
        error: e.message || String(e),
        ...(typeof e?.code === 'string' ? { code: e.code } : {}),
      });
    });
}

// Codex turn stop bypasses the queue for the same reason: the stop intent
// must reach the service while the send operation still owns the queue.
function abortTurn(request, context) {
  const { codexCommands, writeRawLine, writeError } = context;
  const abortId = request.id || '0';
  const key = codexSessionKey(request.params);
  for (const command of codexCommands) {
    if (command.sessionKey !== key || command.method === 'codex.preconnect') continue;
    if (command.started) {
      // Claim this specific request before yielding. A second Stop can then
      // reach the next request even while the first is still winding down.
      codexCommands.delete(command);
      break;
    }
    cancelQueuedCommand(command, context);
    writeRawLine({
      id: abortId, done: true, success: true, result: { stopped: true, reason: 'cancelled-before-enqueue' },
    });
    return;
  }
  codexAbortTurnPersistent(request.params || {})
    .then((result) => writeRawLine({ id: abortId, done: true, success: true, result }))
    .catch((e) => {
      writeError('[daemon] codex.abortTurn error: ' + (e.message || String(e)) + '\n');
      writeRawLine({ id: abortId, done: true, success: false, error: e.message || String(e) });
    });
}

function runControl(request, handler, { writeRawLine }) {
  const id = request.id || '0';
  Promise.resolve().then(() => handler(request.params || {}))
    .then((result) => writeRawLine({ id, done: true, success: true, result }))
    .catch((error) => writeRawLine({
      id,
      done: true,
      success: false,
      error: error?.message || String(error),
    }));
}
