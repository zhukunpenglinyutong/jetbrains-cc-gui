import {
  abortTurnPersistent, getCapabilities, resetRuntimePersistent, steerPersistent, matchesPiTarget,
} from '../services/pi/persistent-pi-service.js';

const controls = new Map([
  ['pi.steer', steerPersistent],
  ['pi.getCapabilities', getCapabilities],
  ['pi.abortTurn', abortTurnPersistent],
  ['pi.resetRuntime', resetRuntimePersistent],
]);

export function dispatchPiControl(request, { queuedPiSends, writeRawLine }) {
  const handler = controls.get(request.method);
  if (!handler) return false;
  const params = request.params || {};
  const done = { id: request.id || '0', done: true };
  if (handler === abortTurnPersistent || handler === resetRuntimePersistent) {
    for (const queued of queuedPiSends) {
      if (handler === abortTurnPersistent && !params.turnId) break;
      if (!matchesPiTarget(queued.params, params)) continue;
      queuedPiSends.delete(queued);
      writeRawLine({ id: queued.id, done: true, success: false, aborted: true, result: { outcome: 'cancelled' } });
      if (handler === abortTurnPersistent) {
        writeRawLine({ ...done, success: true, result: { stopped: true } });
        return true;
      }
    }
  }
  handler(params).then(
    result => writeRawLine({ ...done, success: true, result }),
    error => writeRawLine({ ...done, success: false, error: error.message }),
  );
  return true;
}
