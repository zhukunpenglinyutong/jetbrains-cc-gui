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

const pending = [];
let head = 0;
let pendingBytes = 0;
let queuedDedupeEntries = new Map();
let flushing = false;
let listenersBound = false;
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
      const options = { priority };
      if (typeof isValid === 'function') options.isValid = isValid;
      const result = safeWrite(payload, options);
      if (result && typeof result.then === 'function') return { accepted: true, queued: false };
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

function removeHead() {
  const item = pending[head];
  pending[head] = null;
  head += 1;
  pendingBytes = Math.max(0, pendingBytes - item.bytes);
  if (item.dedupeKey && queuedDedupeEntries.get(item.dedupeKey) === item) {
    queuedDedupeEntries.delete(item.dedupeKey);
  }
  compactQueue();
  return item;
}

function removeEntry(entry) {
  const index = pending.indexOf(entry, head);
  if (index < 0) return false;
  pending.splice(index, 1);
  pendingBytes = Math.max(0, pendingBytes - entry.bytes);
  if (entry.dedupeKey && queuedDedupeEntries.get(entry.dedupeKey) === entry) {
    queuedDedupeEntries.delete(entry.dedupeKey);
  }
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

function handleDrain() {
  flushPending();
}

function handleTransportFailure() {
  failAll('closed');
}

function handleTransportClose() {
  failAll('closed');
}

function failAll(reason) {
  while (head < pending.length) {
    const item = removeHead();
    if (!entryStillValid(item)) continue;
    callSafely(item.onDropped, reason);
  }
  unbindListeners();
}

function scheduleExpiry() {
  clearExpiryTimer();
  if (head >= pending.length) return;
  const item = pending[head];
  const delay = Math.max(0, item.enqueuedAt + item.maxAgeMs - Date.now());
  expiryTimer = setTimeout(() => {
    expiryTimer = null;
    while (head < pending.length) {
      const current = pending[head];
      if (!entryStillValid(current)) {
        removeHead();
        continue;
      }
      if (Date.now() - current.enqueuedAt < current.maxAgeMs) break;
      removeHead();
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
        removeHead();
        continue;
      }
      const result = tryWrite(item.payload, item.priority, item.allowRawStdout, item.isValid);
      // A synchronous transport failure may clear the queue while tryWrite runs.
      if (pending[head] !== item) continue;
      if (result?.accepted !== false) {
        removeHead();
        callSafely(item.onDelivered);
        continue;
      }
      const reason = result?.reason || 'stream_error';
      if (reason === 'invalid') {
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
      removeHead();
      if (entryStillValid(item)) callSafely(item.onDropped, reason);
    }
  } finally {
    flushing = false;
    if (head >= pending.length) unbindListeners();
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
 * @returns {{accepted: boolean, queued?: boolean, duplicate?: boolean, coalesced?: boolean, reason?: string}}
 */
export function deliverProcessEvent(payload, options = {}) {
  const priority = options.priority === 'normal' ? 'normal' : 'control';
  const coalesceKey = options.coalesceKey ?? null;
  const dedupeKey = options.dedupeKey ?? null;
  const allowRawStdout = options.allowRawStdout === true;
  const isValid = typeof options.isValid === 'function' ? options.isValid : null;
  const maxAgeMs = Number.isFinite(options.maxAgeMs)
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

  if (queueCount() === 0) {
    const direct = tryWrite(payload, priority, allowRawStdout, isValid);
    if (direct?.accepted !== false) {
      callSafely(options.onDelivered);
      return { accepted: true, queued: false };
    }
    if (direct?.reason === 'invalid') {
      return { accepted: false, reason: 'invalid' };
    }
    if (direct?.reason === 'closed' || direct?.reason === 'unavailable') {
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
    if (tail && tail.coalesceKey === coalesceKey && entryStillValid(tail)) {
      const delta = bytes - tail.bytes;
      if (pendingBytes + delta <= PROCESS_EVENT_MAX_PENDING_BYTES) {
        tail.payload = payload;
        tail.bytes = bytes;
        pendingBytes += delta;
        return { accepted: true, queued: true, coalesced: true };
      }
    }
  }
  if (queueCount() >= PROCESS_EVENT_MAX_PENDING_EVENTS
      || pendingBytes + bytes > PROCESS_EVENT_MAX_PENDING_BYTES) {
    callSafely(options.onDropped, 'event_queue_full');
    return { accepted: false, reason: 'event_queue_full' };
  }

  pending.push({
    payload,
    bytes,
    priority,
    coalesceKey,
    dedupeKey,
    allowRawStdout,
    isValid,
    maxAgeMs,
    enqueuedAt: Date.now(),
    onDelivered: options.onDelivered,
    onDropped: options.onDropped,
  });
  pendingBytes += bytes;
  if (dedupeKey) queuedDedupeEntries.set(dedupeKey, pending[pending.length - 1]);
  bindListeners();
  scheduleExpiry();
  return { accepted: true, queued: true };
}

/** Introspection for diagnostics and bounded-pressure tests. */
export function getProcessEventQueueStats() {
  return {
    pending: queueCount(),
    pendingBytes,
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
  pending.length = 0;
  head = 0;
  pendingBytes = 0;
  queuedDedupeEntries = new Map();
  flushing = false;
  defaultMaxAgeMs = PROCESS_EVENT_MAX_AGE_MS;
  unbindListeners();
}
