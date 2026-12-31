/**
 * Bounded, ordered delivery for process-level daemon events.
 *
 * Critical Claude receipts/bodies and Codex interaction endings must not be
 * silently lost when the shared stdout writer is temporarily full. Events are
 * written through daemon.js's process-level writer when capacity is available;
 * otherwise a bounded in-memory queue retries them on stdout drain and expires
 * permanently undeliverable entries through the caller's onDropped hook.
 */

export const PROCESS_EVENT_MAX_PENDING_EVENTS = 256;
export const PROCESS_EVENT_MAX_PENDING_BYTES = 8 * 1024 * 1024;
export const PROCESS_EVENT_MAX_AGE_MS = 30_000;
export const PROCESS_EVENT_MAX_DURABLE_EVENTS = 256;
export const PROCESS_EVENT_MAX_DURABLE_BYTES = 4 * 1024 * 1024;
// Only completion receipts may spill into this reserve. Keep one FIFO so a
// terminal cannot overtake an accepted start or an earlier transcript body.
export const PROCESS_EVENT_TERMINAL_RESERVE_EVENTS = 64;
export const PROCESS_EVENT_TERMINAL_RESERVE_BYTES = 1024 * 1024;
export const PROCESS_EVENT_MAX_DELIVERED_DEDUPE = 4096;
export const PROCESS_EVENT_MAX_DELIVERED_STATES = 256;

const pending = [];
let head = 0;
let pendingBytes = 0;
let ordinaryPending = 0;
let ordinaryPendingBytes = 0;
let durablePending = 0;
let durablePendingBytes = 0;
let queuedDedupeEntries = new Map();
let queuedStateEntries = new Map();
let deliveredStates = new Map();
let stateCacheComplete = true;
let fatalDeliveryHandler = null;

/** The daemon must fail pending host requests if even a terminal cannot be retained. */
export function setFatalProcessEventHandler(handler) {
  fatalDeliveryHandler = handler;
}
let deliveredDedupeKeys = new Map();
let flushing = false;
let listenersBound = false;
let writerNeedsDrain = false;
let expiryTimer = null;
let defaultMaxAgeMs = PROCESS_EVENT_MAX_AGE_MS;

function callSafely(callback, value) {
  if (typeof callback !== 'function') return;
  try {
    callback(value);
  } catch {
    // Delivery bookkeeping must never break the queue.
  }
}

function tryWrite(payload, priority, allowRawStdout, isValid) {
  const safeWrite = process.stdout._safeWriteLine;
  if (typeof safeWrite === 'function') {
    try {
      // write() may return true and still fail in its asynchronous callback.
      const options = { priority, onWritten: handleProcessWrite };
      if (typeof isValid === 'function') options.isValid = isValid;
      const result = safeWrite(payload, options);
      if (result && typeof result.then === 'function') return { accepted: true, queued: false };
      if (result?.accepted !== false && (result?.queued === true || result?.buffered === true)) {
        // A drain can move the last event into a still-blocked writer.
        writerNeedsDrain = true;
        bindListeners();
      }
      return result ?? { accepted: true, queued: false };
    } catch (error) {
      return { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
    }
  }
  const originalWrite = process.stdout._originalStdoutWrite;
  if (typeof originalWrite === 'function') {
    try {
      originalWrite.call(process.stdout, JSON.stringify(payload) + '\n', 'utf8');
      return { accepted: true, queued: false };
    } catch (error) {
      return { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
    }
  }
  if (allowRawStdout && typeof process.stdout.write === 'function') {
    try {
      process.stdout.write(JSON.stringify(payload) + '\n', 'utf8');
      return { accepted: true, queued: false };
    } catch (error) {
      return { accepted: false, reason: 'stream_error', error: error?.message || String(error) };
    }
  }
  return { accepted: false, reason: 'unavailable' };
}

function queueCount() {
  return pending.length - head;
}

function entryStillValid(entry) {
  if (!entry || typeof entry.isValid !== 'function') return true;
  try {
    return entry.isValid() !== false;
  } catch {
    return false;
  }
}

function compactQueue() {
  if (head === pending.length) {
    pending.length = 0;
    head = 0;
  } else if (head > 1024 && head * 2 >= pending.length) {
    pending.splice(0, head);
    head = 0;
  }
}

function sameStateValue(left, right) {
  if (Object.is(left, right)) return true;
  if (left == null || right == null || typeof left !== 'object' || typeof right !== 'object') return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function recordStateDelivered(entry) {
  if (!entry?.stateKey) return;
  const terminal = entry.hasTerminalStateValue
    && sameStateValue(entry.stateValue, entry.terminalStateValue);
  deliveredStates.delete(entry.stateKey);
  if (terminal) return;
  deliveredStates.set(entry.stateKey, entry.stateValue);
  while (deliveredStates.size > PROCESS_EVENT_MAX_DELIVERED_STATES) {
    // A missing key no longer proves that the consumer is in the default state.
    stateCacheComplete = false;
    deliveredStates.delete(deliveredStates.keys().next().value);
  }
}

function clearDeliveredState(entry) {
  if (entry?.stateKey) deliveredStates.delete(entry.stateKey);
}

function rememberDeliveredDedupe(dedupeKey) {
  if (!dedupeKey) return;
  deliveredDedupeKeys.delete(dedupeKey);
  deliveredDedupeKeys.set(dedupeKey, true);
  while (deliveredDedupeKeys.size > PROCESS_EVENT_MAX_DELIVERED_DEDUPE) {
    deliveredDedupeKeys.delete(deliveredDedupeKeys.keys().next().value);
  }
}

function accountRemoved(item) {
  pendingBytes = Math.max(0, pendingBytes - item.bytes);
  if (item.durable) {
    durablePending = Math.max(0, durablePending - 1);
    durablePendingBytes = Math.max(0, durablePendingBytes - item.bytes);
  } else {
    ordinaryPending = Math.max(0, ordinaryPending - 1);
    ordinaryPendingBytes = Math.max(0, ordinaryPendingBytes - item.bytes);
  }
  if (item.dedupeKey && queuedDedupeEntries.get(item.dedupeKey) === item) {
    queuedDedupeEntries.delete(item.dedupeKey);
  }
  if (item.stateKey && queuedStateEntries.get(item.stateKey) === item) {
    queuedStateEntries.delete(item.stateKey);
  }
}

function removeHead() {
  const item = pending[head];
  pending[head] = null;
  head += 1;
  accountRemoved(item);
  compactQueue();
  return item;
}

function removeEntry(entry) {
  const index = pending.indexOf(entry, head);
  if (index < 0) return false;
  pending.splice(index, 1);
  accountRemoved(entry);
  compactQueue();
  return true;
}

function clearExpiryTimer() {
  if (expiryTimer) {
    clearTimeout(expiryTimer);
    expiryTimer = null;
  }
}

function unbindListeners() {
  if (!listenersBound) return;
  listenersBound = false;
  process.stdout.removeListener('drain', handleDrain);
  process.stdout.removeListener('error', handleTransportFailure);
  process.stdout.removeListener('close', handleTransportClose);
  clearExpiryTimer();
}

function bindListeners() {
  if (listenersBound) return;
  listenersBound = true;
  process.stdout.on('drain', handleDrain);
  process.stdout.on('error', handleTransportFailure);
  process.stdout.once('close', handleTransportClose);
}

function handleProcessWrite(error) {
  if (error) handleTransportFailure();
}

function handleDrain() {
  writerNeedsDrain = false;
  flushPending();
}

function handleTransportFailure() {
  failAll('closed');
}

function handleTransportClose() {
  failAll('closed');
}

function failAll(reason) {
  writerNeedsDrain = false;
  while (head < pending.length) {
    const item = removeHead();
    if (!entryStillValid(item)) continue;
    clearDeliveredState(item);
    callSafely(item.onDropped, reason);
  }
  deliveredStates.clear();
  deliveredDedupeKeys.clear();
  unbindListeners();
}

function scheduleExpiry() {
  clearExpiryTimer();
  let nextExpiry = Infinity;
  for (let index = head; index < pending.length; index += 1) {
    const candidate = pending[index];
    if (!candidate || candidate.durable) continue;
    nextExpiry = Math.min(nextExpiry, candidate.enqueuedAt + candidate.maxAgeMs);
  }
  if (!Number.isFinite(nextExpiry)) return;
  const delay = Math.max(0, nextExpiry - Date.now());
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    const now = Date.now();
    for (const current of pending.slice(head)) {
      if (!current || current.durable) continue;
      if (now - current.enqueuedAt < current.maxAgeMs) continue;
      if (!entryStillValid(current)) {
        removeEntry(current);
        continue;
      }
      removeEntry(current);
      clearDeliveredState(current);
      callSafely(current.onDropped, 'timeout');
    }
    flushPending();
    scheduleExpiry();
  }, delay);
  expiryTimer.unref?.();
}

function flushPending() {
  if (flushing) return;
  flushing = true;
  try {
    while (head < pending.length) {
      const item = pending[head];
      if (!item) break;
      if (!entryStillValid(item)) {
        clearDeliveredState(item);
        removeHead();
        continue;
      }
      const result = tryWrite(item.payload, item.priority, item.allowRawStdout, item.isValid);
      // A synchronous transport failure may clear the queue while tryWrite runs.
      if (pending[head] !== item) continue;
      if (result?.accepted !== false) {
        recordStateDelivered(item);
        if (item.rememberDedupe && item.dedupeKey) rememberDeliveredDedupe(item.dedupeKey);
        removeHead();
        callSafely(item.onDelivered);
        continue;
      }
      const reason = result?.reason || 'stream_error';
      if (reason === 'invalid') {
        clearDeliveredState(item);
        removeHead();
        continue;
      }
      if (reason === 'closed' || reason === 'unavailable') {
        failAll(reason);
        return;
      }
      if (reason === 'queue_full' || reason === 'waiter_limit' || reason === 'queue_timeout') {
        bindListeners();
        scheduleExpiry();
        return;
      }
      clearDeliveredState(item);
      removeHead();
      if (entryStillValid(item)) callSafely(item.onDropped, reason);
    }
  } finally {
    flushing = false;
    if (head >= pending.length && !writerNeedsDrain) unbindListeners();
  }
}

/**
 * Deliver one process-level daemon event.
 *
 * @param {object} payload NDJSON event object (type: 'daemon', no request id)
 * @param {object} [options]
 * @param {'control'|'normal'} [options.priority]
 * @param {string|null} [options.coalesceKey]
 * @param {string|null} [options.dedupeKey]
 * @param {() => void} [options.onDelivered]
 * @param {(reason: string) => void} [options.onDropped]
 * @param {number} [options.maxAgeMs]
 * @param {boolean} [options.allowRawStdout]
 * @param {() => boolean} [options.isValid] Rechecked before send and delayed callbacks.
 * @param {boolean} [options.terminal] Use reserved admission for completion receipts.
 * @param {boolean} [options.durable] Keep through ordinary-queue expiry; uses the durable budget.
 * @param {string|null} [options.stateKey] Coalesce the latest state per key independently of body retention.
 * @param {*} [options.stateValue] Serializable state value for stateKey coalescing.
 * @param {*} [options.terminalStateValue] State value that releases the delivered-state entry.
 * @param {*} [options.defaultStateValue] Baseline state before any delivery.
 * @param {boolean} [options.rememberDedupe] Keep dedupeKey after delivery (bounded).
 * @returns {{accepted: boolean, queued?: boolean, duplicate?: boolean, coalesced?: boolean, reason?: string}}
 */
export function deliverProcessEvent(payload, options = {}) {
  const priority = options.priority === 'normal' ? 'normal' : 'control';
  const coalesceKey = options.coalesceKey ?? null;
  const dedupeKey = options.dedupeKey ?? null;
  const allowRawStdout = options.allowRawStdout === true;
  const isValid = typeof options.isValid === 'function' ? options.isValid : null;
  const stateKey = options.stateKey == null ? null : String(options.stateKey);
  const hasState = stateKey !== null;
  const durable = options.durable === true || hasState || options.terminal === true;
  const hasTerminalStateValue = hasState && Object.hasOwn(options, 'terminalStateValue');
  const terminal = options.terminal === true || (hasTerminalStateValue
    && sameStateValue(options.stateValue, options.terminalStateValue));
  const hasDefaultStateValue = stateCacheComplete && hasState && Object.hasOwn(options, 'defaultStateValue');
  const rememberDedupe = options.rememberDedupe === true;
  const maxAgeMs = durable ? Infinity : Number.isFinite(options.maxAgeMs)
    ? Math.max(1, options.maxAgeMs)
    : defaultMaxAgeMs;

  let serialized;
  try {
    serialized = JSON.stringify(payload);
  } catch (error) {
    callSafely(options.onDropped, 'serialize_error');
    return { accepted: false, reason: 'serialize_error', error: error?.message || String(error) };
  }
  const bytes = Buffer.byteLength(serialized, 'utf8') + 1;

  if (isValid && !entryStillValid({ isValid })) {
    return { accepted: false, reason: 'invalid' };
  }

  if (hasState) {
    const queued = queuedStateEntries.get(stateKey) ?? null;
    if (queued && sameStateValue(queued.stateValue, options.stateValue)) {
      return { accepted: true, queued: true, duplicate: true };
    }
    if (queued) {
      removeEntry(queued);
      if (queueCount() === 0 && !writerNeedsDrain) unbindListeners();
    }
    const hasDelivered = deliveredStates.has(stateKey);
    const current = hasDelivered
      ? deliveredStates.get(stateKey)
      : (hasDefaultStateValue ? options.defaultStateValue : undefined);
    if ((hasDelivered || hasDefaultStateValue) && sameStateValue(options.stateValue, current)) {
      return { accepted: true, queued: false, duplicate: true, coalesced: true };
    }
  }

  if (rememberDedupe && dedupeKey && deliveredDedupeKeys.has(dedupeKey)) {
    return { accepted: true, queued: false, duplicate: true };
  }

  if (queueCount() === 0) {
    const direct = tryWrite(payload, priority, allowRawStdout, isValid);
    if (direct?.accepted !== false) {
      if (hasState) {
        recordStateDelivered({
          stateKey,
          stateValue: options.stateValue,
          hasTerminalStateValue,
          terminalStateValue: options.terminalStateValue,
        });
      }
      if (rememberDedupe && dedupeKey) rememberDeliveredDedupe(dedupeKey);
      callSafely(options.onDelivered);
      return { accepted: true, queued: false };
    }
    if (direct?.reason === 'invalid') {
      return { accepted: false, reason: 'invalid' };
    }
    if (direct?.reason === 'closed' || direct?.reason === 'unavailable') {
      deliveredStates.clear();
      deliveredDedupeKeys.clear();
      callSafely(options.onDropped, direct.reason);
      return { accepted: false, reason: direct.reason };
    }
    if (direct?.reason !== 'queue_full' && direct?.reason !== 'waiter_limit'
        && direct?.reason !== 'queue_timeout') {
      callSafely(options.onDropped, direct?.reason || 'stream_error');
      return { accepted: false, reason: direct?.reason || 'stream_error' };
    }
  }

  if (dedupeKey && queuedDedupeEntries.has(dedupeKey)) {
    const existing = queuedDedupeEntries.get(dedupeKey);
    if (existing && entryStillValid(existing)) {
      return { accepted: true, queued: true, duplicate: true };
    }
    if (existing) removeEntry(existing);
  }
  if (coalesceKey) {
    const tail = pending[pending.length - 1];
    if (!durable && tail && !tail.durable && tail.coalesceKey === coalesceKey && entryStillValid(tail)) {
      const delta = bytes - tail.bytes;
      if (ordinaryPendingBytes + delta <= PROCESS_EVENT_MAX_PENDING_BYTES) {
        tail.payload = payload;
        tail.bytes = bytes;
        pendingBytes += delta;
        ordinaryPendingBytes += delta;
        return { accepted: true, queued: true, coalesced: true };
      }
    }
  }
  if (durable) {
    const maxEvents = PROCESS_EVENT_MAX_DURABLE_EVENTS + (terminal ? PROCESS_EVENT_TERMINAL_RESERVE_EVENTS : 0);
    const maxBytes = PROCESS_EVENT_MAX_DURABLE_BYTES + (terminal ? PROCESS_EVENT_TERMINAL_RESERVE_BYTES : 0);
    if (durablePending >= maxEvents || durablePendingBytes + bytes > maxBytes) {
      const reason = terminal ? 'terminal_capacity' : 'durable_queue_full';
      if (terminal) callSafely(fatalDeliveryHandler, new Error('Daemon process terminal delivery capacity exhausted'));
      callSafely(options.onDropped, reason);
      return { accepted: false, reason };
    }
  } else if (ordinaryPending >= PROCESS_EVENT_MAX_PENDING_EVENTS
      || ordinaryPendingBytes + bytes > PROCESS_EVENT_MAX_PENDING_BYTES) {
    callSafely(options.onDropped, 'event_queue_full');
    return { accepted: false, reason: 'event_queue_full' };
  }

  const entry = {
    payload,
    bytes,
    priority,
    coalesceKey,
    dedupeKey,
    allowRawStdout,
    isValid,
    durable,
    maxAgeMs,
    stateKey,
    stateValue: options.stateValue,
    hasTerminalStateValue,
    terminalStateValue: options.terminalStateValue,
    rememberDedupe,
    enqueuedAt: Date.now(),
    onDelivered: options.onDelivered,
    onDropped: options.onDropped,
  };
  pending.push(entry);
  pendingBytes += bytes;
  if (durable) {
    durablePending += 1;
    durablePendingBytes += bytes;
  } else {
    ordinaryPending += 1;
    ordinaryPendingBytes += bytes;
  }
  if (dedupeKey) queuedDedupeEntries.set(dedupeKey, entry);
  if (stateKey) queuedStateEntries.set(stateKey, entry);
  bindListeners();
  scheduleExpiry();
  return { accepted: true, queued: true };
}

/** Introspection for diagnostics and bounded-pressure tests. */
export function getProcessEventQueueStats() {
  return {
    pending: queueCount(),
    pendingBytes,
    ordinaryPending,
    ordinaryPendingBytes,
    durablePending,
    durablePendingBytes,
    stateEntries: queuedStateEntries.size,
    deliveredStates: deliveredStates.size,
    deliveredDedupe: deliveredDedupeKeys.size,
    listenersBound,
    flushing,
  };
}

/** Test-only clock control so formal tests need not wait the full 30s. */
export function setProcessEventMaxAgeForTests(maxAgeMs) {
  defaultMaxAgeMs = Number.isFinite(maxAgeMs) && maxAgeMs > 0
    ? maxAgeMs
    : PROCESS_EVENT_MAX_AGE_MS;
}

/** Test-only cleanup so one test cannot leak queued events into the next. */
export function resetProcessEventQueueForTests() {
  writerNeedsDrain = false;
  pending.length = 0;
  head = 0;
  pendingBytes = 0;
  ordinaryPending = 0;
  ordinaryPendingBytes = 0;
  durablePending = 0;
  durablePendingBytes = 0;
  queuedDedupeEntries = new Map();
  queuedStateEntries = new Map();
  deliveredStates = new Map();
  stateCacheComplete = true;
  deliveredDedupeKeys = new Map();
  flushing = false;
  defaultMaxAgeMs = PROCESS_EVENT_MAX_AGE_MS;
  unbindListeners();
}
