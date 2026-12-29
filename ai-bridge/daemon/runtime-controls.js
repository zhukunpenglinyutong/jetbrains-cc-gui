import { abortCurrentTurn, setPermissionModePersistent } from '../services/claude/persistent-query-service.js';
import {
  abortCurrentTurn as grokAbortCurrentTurn,
  setPermissionModePersistent as grokSetPermissionModePersistent,
} from '../services/grok/persistent-acp-service.js';
import {
  abortCurrentTurn as zcodeAbortCurrentTurn,
  setPermissionModePersistent as zcodeSetPermissionModePersistent,
} from '../services/zcode/persistent-zcode-service.js';
import { setPermissionModePersistent as geminiSetPermissionModePersistent } from '../services/gemini/persistent-agy-service.js';

const permissionHandlers = new Map([
  ['claude.setPermissionMode', setPermissionModePersistent],
  ['grok.setPermissionMode', grokSetPermissionModePersistent],
  ['zcode.setPermissionMode', zcodeSetPermissionModePersistent],
  ['gemini.setPermissionMode', geminiSetPermissionModePersistent],
]);

export function dispatchRuntimeControl(request, context, activeRequestId) {
  if (request.method === 'abort') {
    abortCurrentRequest(request, context, activeRequestId);
    return true;
  }
  if (request.method === 'gemini.abortTurn') {
    context.geminiSends.get(request.params?.turnId)?.abort();
    context.writeRawLine({ id: request.id || '0', done: true, success: true });
    return true;
  }
  const handler = permissionHandlers.get(request.method);
  if (!handler) return false;
  setPermissionMode(request, handler, context);
  return true;
}

// Abort bypasses the command queue — must run immediately to cancel active work
function abortCurrentRequest(request, { writeRawLine, writeError }, targetId) {
  writeError(
    `[daemon] Abort requested, active request: ${targetId || 'none'}\n`,
    'utf8'
  );
  if (targetId) {
    // Fire-and-forget for every provider with a persistent runtime.
    // Codex is absent here on purpose: its stop intent targets a specific
    // channelId/sessionEpoch and goes through `codex.abortTurn`, which
    // bypasses the queue with the session key attached. A keyless call
    // could never resolve the right session service.
    Promise.all([
      abortCurrentTurn().catch((e) => writeError(`[daemon] Claude abort error: ${e.message}\n`, 'utf8')),
      grokAbortCurrentTurn().catch((e) => writeError(`[daemon] Grok abort error: ${e.message}\n`, 'utf8')),
      zcodeAbortCurrentTurn().catch((e) => writeError(`[daemon] ZCode abort error: ${e.message}\n`, 'utf8')),
    ]);
  }
  writeRawLine({ id: request.id || '0', done: true, success: true });
}

// Live permission-mode switch bypasses the command queue: it targets the
// runtime backing the in-progress turn and must apply before that turn's
// next tool call. Queuing it behind the turn's own processRequest would
// defer the switch until the turn ends, defeating the purpose. Like abort,
// it runs fire-and-forget and emits its own done signal via writeRawLine.
function setPermissionMode(request, handler, { writeRawLine, writeError }) {
  const id = request.id || '0';
  const isClaude = request.method === 'claude.setPermissionMode';
  const label = isClaude ? 'setPermissionMode' : request.method;
  if (!request.id && (isClaude || request.method === 'grok.setPermissionMode')) {
    // Without a real request id the done signal carries id='0', which the
    // Java side has no pending handler for — it would silently drop the
    // signal and only surface via the 10s timeout. Warn so this is visible.
    writeError(
      `[daemon] ${label} arrived without request.id; done signal may be orphaned\n`,
      'utf8'
    );
  }
  handler(request.params || {})
    .then((status) => {
      if (request.method === 'gemini.setPermissionMode') {
        writeRawLine({ id, done: true, success: true, result: { status } });
      } else {
        writeRawLine({ id, done: true, success: true });
      }
    })
    .catch((e) => {
      writeError(`[daemon] ${label} error: ${e.message}\n`, 'utf8');
      writeRawLine({ id, done: true, success: false, error: e.message || String(e) });
    });
}
