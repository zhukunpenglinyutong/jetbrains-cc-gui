import {
  abortTurnPersistent,
  askSideQuestionPersistent,
  matchesClaudeStopTarget,
  steerPersistent,
  validateClaudeStopTarget,
} from '../services/claude/persistent-query-service.js';
import { isSteerCapable } from '../services/claude/steer-service.js';
import { getRuntimeForSession, getActiveTurnRuntime } from '../services/claude/runtime-registry.js';
import { getSessionMcpStatuses } from '../services/claude/mcp-status/session-status.js';
import { regenerateSessionTitle } from '../services/session-title-service.js';

// Dispatch synchronously. In particular, queued sends must be marked as
// cancelled before a pending commandQueue callback can claim them.
export function dispatchClaudeControl(request, context) {
  switch (request.method) {
    case 'claude.abortTurn':
      abortTurn(request, context);
      return true;
    case 'claude.steer':
      steer(request, context);
      return true;
    case 'claude.getCapabilities':
      getCapabilities(request, context);
      return true;
    case 'claude.regenerateTitle':
      regenerateTitle(request, context);
      return true;
    case 'claude.cancelSideQuestion':
      context.sideQuestions.get(request.params?.sideQuestionId)?.abort();
      context.writeRawLine({ id: request.id || '0', done: true, success: true });
      return true;
    case 'claude.askSideQuestion':
      askSideQuestion(request, context);
      return true;
    case 'claude.getSessionMcpStatuses':
      sessionMcpStatuses(request, context);
      return true;
    default:
      return false;
  }
}

// Read-only and bypasses the queue, so the settings page does not wait for a running turn.
function sessionMcpStatuses(request, { writeRawLine }) {
  const { cwd, projectTrusted } = request.params || {};
  getSessionMcpStatuses(cwd, projectTrusted === true)
    .then((statuses) => writeRawLine({ id: request.id || '0', done: true, success: true, result: { statuses } }))
    .catch((error) => writeRawLine({ id: request.id || '0', done: true, success: false, error: error.name }));
}

// Native workflows can outlive the send request. Stop must still reach the
// exact Claude session between turns and must never wait behind its work.
function abortTurn(request, { queuedClaudeSends, writeRawLine }) {
  const target = request.params || {};
  const fail = error => writeRawLine({
    id: request.id || '0',
    done: true,
    success: false,
    error: error.message || String(error),
  });
  try {
    validateClaudeStopTarget(target, [...queuedClaudeSends].map(send => send.request.params));
    let cancelledQueued = 0;
    for (const send of queuedClaudeSends) {
      if (!matchesClaudeStopTarget(send.request.params, target)) continue;
      send.cancelled = true;
      queuedClaudeSends.delete(send);
      cancelledQueued++;
      // This send has never reached the provider. Complete its own request
      // immediately without touching the unrelated activeRequestId.
      writeRawLine({
        id: send.request.id || '0',
        done: true,
        success: false,
        aborted: true,
        result: { outcome: 'cancelled' },
      });
    }
    abortTurnPersistent(target).then(result => {
      const stopped = result.stopped || cancelledQueued > 0;
      // Command success means the requested owner is quiescent, including
      // an already-reaped runtime. It does not fabricate cancellation of an
      // original send: that request retains its own terminal outcome.
      writeRawLine({ id: request.id || '0', done: true, success: true, result: { stopped } });
    }).catch(fail);
  } catch (error) {
    fail(error);
  }
}

// Steer injects a queued message into the RUNNING foreground turn, so it
// bypasses the command queue exactly like setPermissionMode. It must run
// fire-and-forget and emit its own done via writeRawLine: it never owns
// activeRequestId, and the authoritative receipt is sent out-of-band by
// steer-service through emitDaemonEvent (not on this request's stream).
function steer(request, { writeRawLine, writeError }) {
  const steerId = request.id || '0';
  const params = request.params || {};
  Promise.resolve()
    .then(() => steerPersistent(params))
    .then((result) => {
      if (result?.accepted) {
        writeRawLine({
          id: steerId,
          done: true,
          success: true,
          result: { accepted: true, steerId: params.steerId, steerUuid: result.steerUuid },
        });
      } else {
        writeRawLine({
          id: steerId,
          done: true,
          success: false,
          result: { accepted: false, steerId: params.steerId, reason: result?.reason },
        });
      }
    })
    .catch((e) => {
      // Keep the failure on this request's done line; never throw into the
      // process-level uncaughtException/unhandledRejection handlers.
      writeError(`[daemon] claude.steer error: ${e.message}\n`, 'utf8');
      writeRawLine({
        id: steerId,
        done: true,
        success: false,
        result: { accepted: false, steerId: params.steerId, reason: e?.message || String(e) },
      });
    });
}

// Capability probe for the steer gate. Source of truth for webview's
// capabilities.steer; no state cached here. Never owns activeRequestId.
function getCapabilities(request, { writeRawLine, writeError }) {
  const capId = request.id || '0';
  const params = request.params || {};
  try {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    // A specific session that has no runtime yet must NOT borrow another
    // session's capability: that runtime belongs to a different session and
    // a real steer against this one would then be rejected session_mismatch.
    // Only an anonymous probe (no sessionId) falls back to the active turn.
    const runtime = sessionId ? getRuntimeForSession(sessionId) : getActiveTurnRuntime();
    writeRawLine({
      id: capId,
      done: true,
      success: true,
      result: { steer: isSteerCapable(runtime) },
    });
  } catch (e) {
    // Every request writes a done line; never leak to the process handler.
    writeError(`[daemon] claude.getCapabilities error: ${e.message}\n`, 'utf8');
    writeRawLine({
      id: capId,
      done: true,
      success: false,
      error: e?.message || String(e),
    });
  }
}

// On-demand title regeneration bypasses the long-operation FIFO: it only
// reads the session JSONL and appends one row, never touches a live
// runtime, and must not wait behind a streaming turn (the history-list
// refresh button would spin for minutes). Its daemon events go through
// the out-of-band stdout writer, so a concurrent active request is never
// disturbed.
function regenerateTitle(request, { writeRawLine }) {
  const { sessionId, cwd, supplierId } = request.params || {};
  regenerateSessionTitle(sessionId, cwd || null, supplierId ?? null)
    .then((result) => writeRawLine({ id: request.id || '0', done: true, ...result }))
    .catch((error) => writeRawLine({
      id: request.id || '0',
      done: true,
      success: false,
      code: error?.code,
      error: error?.message || String(error),
    }));
}

// Side questions (/btw) bypass the long-operation FIFO: they must be
// answerable while the main turn is still streaming, and they never touch
// the active request identity. The answer travels in the done envelope.
function askSideQuestion(request, { sideQuestions, writeRawLine }) {
  const askId = request.id || '0';
  const key = request.params?.sideQuestionId || askId;
  const controller = new AbortController();
  sideQuestions.set(key, controller);
  Promise.resolve()
    .then(() => askSideQuestionPersistent(request.params || {}, controller))
    .then((result) => writeRawLine({ id: askId, done: true, success: true, result }))
    .catch((error) => writeRawLine({
      id: askId,
      done: true,
      success: false,
      error: error?.message || String(error),
      ...(typeof error?.code === 'string' ? { code: error.code } : {}),
    }))
    .finally(() => sideQuestions.delete(key));
}
