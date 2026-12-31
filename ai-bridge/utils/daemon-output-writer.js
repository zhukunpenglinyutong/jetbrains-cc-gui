/**
 * Bounded NDJSON writer shared by the daemon's process-level and request-level
 * output paths. It stops handing data to the underlying stream when Node reports
 * backpressure, queues a bounded amount in user space, and never rewrites a
 * chunk after Writable.write() has accepted it.
 */

export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_QUEUE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_QUEUE_ITEMS = 100_000;
export const DEFAULT_CONTROL_RESERVE_BYTES = 1 * 1024 * 1024;
export const DEFAULT_CONTROL_RESERVE_ITEMS = 256;
export const DEFAULT_MAX_WAITERS = 64;
export const DEFAULT_MAX_DURABLE_WAITERS = 64;
export const DEFAULT_MAX_DURABLE_WAITER_BYTES = 1 * 1024 * 1024;
const ERROR_LISTENER_FALLBACK_MS = 5_000;

export function normalizeStdoutWriteArgs(chunk, encoding, callback) {
  let effectiveEncoding = encoding;
  let effectiveCallback = callback;
  if (typeof effectiveEncoding === 'function') {
    effectiveCallback = effectiveEncoding;
    effectiveEncoding = undefined;
  }
  const resolvedEncoding = effectiveEncoding || 'utf8';
  if (typeof chunk === 'string') {
    return { text: chunk, encoding: resolvedEncoding, callback: effectiveCallback };
  }
  if (Buffer.isBuffer(chunk)) {
    return { text: chunk.toString(resolvedEncoding), encoding: resolvedEncoding, callback: effectiveCallback };
  }
  if (chunk instanceof Uint8Array) {
    return { text: Buffer.from(chunk).toString(resolvedEncoding), encoding: resolvedEncoding, callback: effectiveCallback };
  }
  throw new TypeError('The "chunk" argument must be of type string or an instance of Buffer or Uint8Array');
}

function normalizeLine(text) {
  return text.endsWith('\n') ? text : `${text}\n`;
}

export class DaemonOutputWriter {
  constructor(stream, options = {}) {
    if (!stream || typeof stream.on !== 'function' || typeof stream.removeListener !== 'function') {
      throw new TypeError('DaemonOutputWriter requires a readable event emitter stream');
    }
    this.stream = stream;
    this.writeImpl = options.write ?? stream.write.bind(stream);
    this.getWritableLength = options.getWritableLength
      ?? (() => Number.isFinite(stream.writableLength) ? stream.writableLength : 0);
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxQueueBytes = options.maxQueueBytes ?? DEFAULT_MAX_QUEUE_BYTES;
    this.maxQueueItems = options.maxQueueItems ?? DEFAULT_MAX_QUEUE_ITEMS;
    this.controlReserveBytes = options.controlReserveBytes ?? DEFAULT_CONTROL_RESERVE_BYTES;
    this.controlReserveItems = options.controlReserveItems ?? DEFAULT_CONTROL_RESERVE_ITEMS;
    this.maxWaiters = options.maxWaiters ?? DEFAULT_MAX_WAITERS;
    this.maxWaiterBytes = options.maxWaiterBytes ?? this.maxQueueBytes;
    this.maxDurableWaiters = options.maxDurableWaiters ?? DEFAULT_MAX_DURABLE_WAITERS;
    this.maxDurableWaiterBytes = options.maxDurableWaiterBytes ?? DEFAULT_MAX_DURABLE_WAITER_BYTES;
    this.onError = options.onError ?? (() => {});
    this.onReject = options.onReject ?? (() => {});

    this.queue = [];
    this.queueHead = 0;
    this.queuedBytes = 0;
    this.queuedControlItems = 0;
    this.queuedControlBytes = 0;
    this.waiters = [];
    this.waiterBytes = 0;
    this.ordinaryWaiterCount = 0;
    this.durableWaiterCount = 0;
    this.durableWaiterBytes = 0;
    this.idleChecks = new Set();
    this.draining = false;
    this.pendingStreamWrites = 0;
    this.closed = false;
    this.error = null;
    this._errorListenerCleanup = null;
    this.stats = {
      acceptedBytes: 0,
      writtenItems: 0,
      queuedItems: 0,
      rejectedItems: 0,
      queuedPeakBytes: 0,
      queuedPeakItems: 0,
      queuedControlPeakItems: 0,
      queuedControlPeakBytes: 0,
      projectedPeakBytes: 0,
      waiterPeakBytes: 0,
      durableWaiterPeakBytes: 0,
      drainCount: 0,
    };

    this._onDrain = () => {
      if (this.closed) return;
      this.draining = false;
      this.stats.drainCount += 1;
      this.#flush();
    };
    this._onError = (error) => {
      this.#releaseErrorListener();
      this.stream.removeListener('close', this._onClose);
      this.#failAll(error instanceof Error ? error : new Error(String(error)));
    };
    this._onClose = () => {
      this.#releaseErrorListener();
      this.#failAll(new Error('Daemon output stream closed'));
    };

    if (stream.destroyed || stream.writableEnded) {
      this.closed = true;
      this.error = new Error('Daemon output stream is not writable');
      return;
    }
    stream.on('drain', this._onDrain);
    stream.on('error', this._onError);
    stream.once('close', this._onClose);
  }

  getStats() {
    return {
      ...this.stats,
      queuedBytes: this.queuedBytes,
      queuedQueueItems: this.#queueCount(),
      queuedControlItems: this.queuedControlItems,
      queuedControlBytes: this.queuedControlBytes,
      streamBufferedBytes: this.getWritableLength(),
      queuedWaiters: this.waiters.length,
      waiterBytes: this.waiterBytes,
      durableWaiters: this.durableWaiterCount,
      durableWaiterBytes: this.durableWaiterBytes,
      closed: this.closed,
    };
  }

  writeObject(obj, options = {}) {
    const prepared = this.#prepareObject(obj, options);
    if (!prepared.ok) return this.#rejectResult(prepared.result, options.priority);
    return this.#acceptOrReject(prepared);
  }

  writeSerialized(text, options = {}) {
    const prepared = this.#prepareSerialized(text, options);
    if (!prepared.ok) return this.#rejectResult(prepared.result, options.priority);
    return this.#acceptOrReject(prepared);
  }

  writeObjectWhenReady(obj, options = {}) {
    const durable = options.durable === true;
    if (this.closed) {
      return Promise.resolve(this.#rejectResult(
        { accepted: false, reason: 'closed', error: this.error?.message || 'Daemon output stream is closed' },
        options.priority,
      ));
    }
    if (durable) {
      if (this.durableWaiterCount >= this.maxDurableWaiters
          || this.durableWaiterBytes >= this.maxDurableWaiterBytes) {
        return Promise.resolve(this.#rejectResult({ accepted: false, reason: 'terminal_capacity' }, options.priority));
      }
    } else if (this.ordinaryWaiterCount >= this.maxWaiters || this.waiterBytes >= this.maxWaiterBytes) {
      return Promise.resolve(this.#rejectResult({ accepted: false, reason: 'waiter_limit' }, options.priority));
    }
    const prepared = this.#prepareObject(obj, options);
    if (!prepared.ok) return Promise.resolve(this.#rejectResult(prepared.result, options.priority));
    return this.#waitForPrepared(prepared, options, durable);
  }

  writeSerializedWhenReady(text, options = {}) {
    const durable = options.durable === true;
    if (this.closed) {
      return Promise.resolve(this.#rejectResult(
        { accepted: false, reason: 'closed', error: this.error?.message || 'Daemon output stream is closed' },
        options.priority,
      ));
    }
    if (durable) {
      if (this.durableWaiterCount >= this.maxDurableWaiters
          || this.durableWaiterBytes >= this.maxDurableWaiterBytes) {
        return Promise.resolve(this.#rejectResult({ accepted: false, reason: 'terminal_capacity' }, options.priority));
      }
    } else if (this.ordinaryWaiterCount >= this.maxWaiters || this.waiterBytes >= this.maxWaiterBytes) {
      return Promise.resolve(this.#rejectResult({ accepted: false, reason: 'waiter_limit' }, options.priority));
    }
    const prepared = this.#prepareSerialized(text, options);
    if (!prepared.ok) return Promise.resolve(this.#rejectResult(prepared.result, options.priority));
    return this.#waitForPrepared(prepared, options, durable);
  }

  async #waitForPrepared(prepared, options, durable = false) {
    const first = this.#preflight(prepared);
    if (!first) return this.#enqueuePrepared(prepared);
    if (first.reason !== 'queue_full') {
      return this.#rejectResult(first, options.priority);
    }
    if (durable) {
      if (prepared.bytes > this.maxDurableWaiterBytes) {
        return this.#rejectResult({ ...first, reason: 'terminal_record_too_large', bytes: prepared.bytes }, options.priority);
      }
      if (this.durableWaiterCount >= this.maxDurableWaiters
          || this.durableWaiterBytes + prepared.bytes > this.maxDurableWaiterBytes) {
        return this.#rejectResult({ ...first, reason: 'terminal_capacity', bytes: prepared.bytes }, options.priority);
      }
      return await new Promise((resolve) => {
        const waiter = { prepared, resolve, timer: null, durable: true };
        this.durableWaiterCount += 1;
        this.durableWaiterBytes += prepared.bytes;
        this.stats.durableWaiterPeakBytes = Math.max(this.stats.durableWaiterPeakBytes, this.durableWaiterBytes);
        this.waiters.push(waiter);
      });
    }
    if (this.ordinaryWaiterCount >= this.maxWaiters) {
      return this.#rejectResult(first, options.priority);
    }
    if (this.waiterBytes + prepared.bytes > this.maxWaiterBytes) {
      return this.#rejectResult({ ...first, reason: 'waiter_limit' }, options.priority);
    }
    return await new Promise((resolve) => {
      const waiter = { prepared, resolve, timer: null, durable: false };
      this.ordinaryWaiterCount += 1;
      this.waiterBytes += prepared.bytes;
      this.stats.waiterPeakBytes = Math.max(this.stats.waiterPeakBytes, this.waiterBytes);
      waiter.timer = setTimeout(() => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
          this.ordinaryWaiterCount = Math.max(0, this.ordinaryWaiterCount - 1);
          this.waiterBytes = Math.max(0, this.waiterBytes - prepared.bytes);
        }
        resolve(this.#rejectResult({ accepted: false, reason: 'queue_timeout', bytes: prepared.bytes }, options.priority));
      }, options.timeoutMs ?? 30_000);
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  waitForIdle(timeoutMs = 1_000) {
    if (this.closed) return Promise.resolve(false);
    if (this.#queueCount() === 0 && this.pendingStreamWrites === 0 && this.getWritableLength() === 0) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.idleChecks.delete(check);
        resolve(value);
      };
      const check = () => {
        if (this.closed) finish(false);
        else if (this.#queueCount() === 0 && this.pendingStreamWrites === 0 && this.getWritableLength() === 0) {
          finish(true);
        }
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      timer.unref?.();
      this.idleChecks.add(check);
    });
  }

  close(error = new Error('Daemon output writer closed')) {
    this.#failAll(error);
  }

  #prepareObject(obj, options) {
    let text;
    try {
      text = JSON.stringify(obj);
    } catch (error) {
      return {
        ok: false,
        result: { accepted: false, reason: 'serialize_error', error: error?.message || String(error) },
      };
    }
    if (typeof text !== 'string') {
      return { ok: false, result: { accepted: false, reason: 'serialize_error', error: 'value is not serializable' } };
    }
    return this.#prepareSerialized(text, options);
  }

  #prepareSerialized(text, options) {
    if (typeof text !== 'string') {
      return { ok: false, result: { accepted: false, reason: 'serialize_error', error: 'line must be a string' } };
    }
    const line = normalizeLine(text);
    const bytes = Buffer.byteLength(line, 'utf8');
    return {
      ok: true,
      text: line,
      bytes,
      priority: options.priority === 'control' ? 'control' : 'normal',
      id: options.id ?? null,
      isValid: typeof options.isValid === 'function' ? options.isValid : null,
      onWritten: options.onWritten,
    };
  }

  #preflight(prepared) {
    if (this.closed) {
      return { accepted: false, reason: 'closed', error: this.error?.message || 'Daemon output stream is closed' };
    }
    if (!this.#itemStillValid(prepared)) {
      return { accepted: false, reason: 'invalid', bytes: prepared.bytes };
    }
    if (prepared.bytes > this.maxLineBytes) {
      return { accepted: false, reason: 'line_too_large', bytes: prepared.bytes, limit: this.maxLineBytes };
    }
    const reserveEligible = prepared.priority === 'control'
      && prepared.bytes <= this.controlReserveBytes;
    const itemLimit = this.maxQueueItems + (reserveEligible ? this.controlReserveItems : 0);
    if (this.#queueCount() >= itemLimit) {
      return { accepted: false, reason: 'queue_full', bytes: prepared.bytes, limit: itemLimit, limitKind: 'items' };
    }
    const limit = this.maxQueueBytes + (reserveEligible ? this.controlReserveBytes : 0);
    const projected = this.getWritableLength() + this.queuedBytes + prepared.bytes;
    this.stats.projectedPeakBytes = Math.max(this.stats.projectedPeakBytes, projected);
    if (projected > limit) {
      return { accepted: false, reason: 'queue_full', bytes: prepared.bytes, projected, limit };
    }
    return null;
  }

  #acceptOrReject(prepared) {
    const rejection = this.#preflight(prepared);
    if (rejection) return this.#rejectResult(rejection, prepared.priority);
    return this.#enqueuePrepared(prepared);
  }

  #enqueuePrepared(prepared) {
    const projected = this.getWritableLength() + this.queuedBytes + prepared.bytes;
    const item = {
      text: prepared.text,
      bytes: prepared.bytes,
      priority: prepared.priority,
      id: prepared.id,
      isValid: prepared.isValid,
      onWritten: typeof prepared.onWritten === 'function' ? prepared.onWritten : null,
    };
    if (this.draining || this.#queueCount() > 0) {
      this.queue.push(item);
      this.queuedBytes += prepared.bytes;
      if (prepared.priority === 'control') {
        this.queuedControlItems += 1;
        this.queuedControlBytes += prepared.bytes;
      }
      this.stats.queuedItems += 1;
      this.stats.queuedPeakBytes = Math.max(this.stats.queuedPeakBytes, this.queuedBytes);
      this.stats.queuedPeakItems = Math.max(this.stats.queuedPeakItems, this.#queueCount());
      this.stats.queuedControlPeakItems = Math.max(this.stats.queuedControlPeakItems, this.queuedControlItems);
      this.stats.queuedControlPeakBytes = Math.max(this.stats.queuedControlPeakBytes, this.queuedControlBytes);
      return { accepted: true, queued: true, bytes: prepared.bytes, projected };
    }
    const written = this.#writeNow(item);
    if (!written.accepted) return { ...written, bytes: prepared.bytes, projected };
    return { accepted: true, queued: false, bytes: prepared.bytes, projected, buffered: written.buffered };
  }

  #writeNow(item) {
    const onWritten = item.onWritten;
    let callbackDone = false;
    let synchronousCallbackError = null;
    const finish = (error = null) => {
      if (callbackDone) return;
      callbackDone = true;
      this.pendingStreamWrites = Math.max(0, this.pendingStreamWrites - 1);
      let callbackFailure = null;
      if (onWritten) {
        try {
          onWritten(error);
        } catch (callbackError) {
          callbackFailure = callbackError instanceof Error ? callbackError : new Error(String(callbackError));
        }
      }
      if (error) {
        synchronousCallbackError = error instanceof Error ? error : new Error(String(error));
        // A real Writable may still emit 'error' after the write callback
        // reports a failure, so keep the error listener until that happens.
        this.#failAll(synchronousCallbackError, { keepErrorListener: true });
      }
      else {
        if (callbackFailure) {
          try {
            this.onError(callbackFailure);
          } catch {
            // Error reporting must not break the writer.
          }
        }
        this.#satisfyWaiters();
        this.#notifyIdleChecks();
      }
    };
    try {
      this.pendingStreamWrites += 1;
      const ok = this.writeImpl(item.text, 'utf8', (error) => finish(error ?? null));
      this.stats.acceptedBytes += item.bytes;
      this.stats.writtenItems += 1;
      if (ok === false) this.draining = true;
      if (synchronousCallbackError) {
        return {
          accepted: false,
          reason: 'stream_error',
          error: synchronousCallbackError.message,
          callbackCalled: true,
        };
      }
      return { accepted: true, buffered: ok === false };
    } catch (error) {
      const normalized = error instanceof Error ? error : new Error(String(error));
      const callbackCalled = callbackDone;
      if (!callbackDone) {
        callbackDone = true;
        this.pendingStreamWrites = Math.max(0, this.pendingStreamWrites - 1);
      }
      this.#failAll(normalized);
      return {
        accepted: false,
        reason: 'stream_error',
        error: normalized.message,
        callbackCalled,
      };
    }
  }

  #flush() {
    if (this.closed) {
      this.#notifyIdleChecks();
      return;
    }
    while (!this.closed && !this.draining && this.#queueCount() > 0) {
      const item = this.queue[this.queueHead];
      this.queue[this.queueHead] = null;
      this.queueHead += 1;
      this.queuedBytes -= item.bytes;
      if (item.priority === 'control') {
        this.queuedControlItems = Math.max(0, this.queuedControlItems - 1);
        this.queuedControlBytes = Math.max(0, this.queuedControlBytes - item.bytes);
      }
      if (!this.#itemStillValid(item)) continue;
      this.#writeNow(item);
    }
    this.#compactQueue();
    this.#satisfyWaiters();
    this.#notifyIdleChecks();
  }

  #queueCount() {
    return this.queue.length - this.queueHead;
  }

  #itemStillValid(item) {
    if (!item || typeof item.isValid !== 'function') return true;
    try {
      return item.isValid() !== false;
    } catch {
      return false;
    }
  }

  #compactQueue() {
    if (this.queueHead >= this.queue.length) {
      this.queue.length = 0;
      this.queueHead = 0;
    } else if (this.queueHead > 1024 && this.queueHead * 2 >= this.queue.length) {
      this.queue.splice(0, this.queueHead);
      this.queueHead = 0;
    }
  }

  #releaseErrorListener() {
    if (this._errorListenerCleanup) {
      clearTimeout(this._errorListenerCleanup);
      this._errorListenerCleanup = null;
    }
    this.stream.removeListener('error', this._onError);
  }

  #scheduleErrorListenerCleanup() {
    if (this._errorListenerCleanup) return;
    this._errorListenerCleanup = setTimeout(() => {
      this._errorListenerCleanup = null;
      this.#releaseErrorListener();
      this.stream.removeListener('close', this._onClose);
    }, ERROR_LISTENER_FALLBACK_MS);
    this._errorListenerCleanup.unref?.();
  }

  #satisfyWaiters() {
    for (let index = 0; index < this.waiters.length;) {
      const waiter = this.waiters[index];
      if (this.closed) {
        this.waiters.splice(index, 1);
        if (waiter.durable) {
          this.durableWaiterCount = Math.max(0, this.durableWaiterCount - 1);
          this.durableWaiterBytes = Math.max(0, this.durableWaiterBytes - waiter.prepared.bytes);
        } else {
          this.ordinaryWaiterCount = Math.max(0, this.ordinaryWaiterCount - 1);
          this.waiterBytes = Math.max(0, this.waiterBytes - waiter.prepared.bytes);
        }
        clearTimeout(waiter.timer);
        waiter.resolve({ accepted: false, reason: 'closed', error: this.error?.message || 'Daemon output stream is closed' });
        continue;
      }
      const rejection = this.#preflight(waiter.prepared);
      if (rejection) {
        if (rejection.reason === 'invalid') {
          this.waiters.splice(index, 1);
          if (waiter.durable) {
            this.durableWaiterCount = Math.max(0, this.durableWaiterCount - 1);
            this.durableWaiterBytes = Math.max(0, this.durableWaiterBytes - waiter.prepared.bytes);
          } else {
            this.ordinaryWaiterCount = Math.max(0, this.ordinaryWaiterCount - 1);
            this.waiterBytes = Math.max(0, this.waiterBytes - waiter.prepared.bytes);
          }
          clearTimeout(waiter.timer);
          waiter.resolve(rejection);
          continue;
        }
        index += 1;
        continue;
      }
      this.waiters.splice(index, 1);
      if (waiter.durable) {
        this.durableWaiterCount = Math.max(0, this.durableWaiterCount - 1);
        this.durableWaiterBytes = Math.max(0, this.durableWaiterBytes - waiter.prepared.bytes);
      } else {
        this.ordinaryWaiterCount = Math.max(0, this.ordinaryWaiterCount - 1);
        this.waiterBytes = Math.max(0, this.waiterBytes - waiter.prepared.bytes);
      }
      clearTimeout(waiter.timer);
      waiter.resolve(this.#enqueuePrepared(waiter.prepared));
    }
  }

  #notifyIdleChecks() {
    for (const check of [...this.idleChecks]) check();
  }

  #rejectResult(result, priority) {
    this.stats.rejectedItems += 1;
    try {
      this.onReject({ ...result, priority: priority === 'control' ? 'control' : 'normal' });
    } catch {
      // Rejection reporting must never break the writer.
    }
    return result;
  }

  #failAll(error, { keepErrorListener = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    this.stream.removeListener('drain', this._onDrain);
    if (keepErrorListener) {
      // Node's Writable emits 'error' after a write callback error. Keep the
      // listener attached until the stream emits it or closes, with a bounded
      // fallback so a custom stream that never emits cannot leak listeners.
      this.#scheduleErrorListenerCleanup();
    } else {
      this.#releaseErrorListener();
      this.stream.removeListener('close', this._onClose);
    }
    const queued = this.queue.slice(this.queueHead);
    this.queue.length = 0;
    this.queueHead = 0;
    this.queuedBytes = 0;
    this.queuedControlItems = 0;
    this.queuedControlBytes = 0;
    for (const item of queued) {
      if (!item.onWritten) continue;
      try {
        item.onWritten(error);
      } catch {
        // Best effort while the output stream is failing.
      }
    }
    this.waiterBytes = 0;
    this.ordinaryWaiterCount = 0;
    this.durableWaiterCount = 0;
    this.durableWaiterBytes = 0;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ accepted: false, reason: 'closed', error: error.message });
    }
    this.#notifyIdleChecks();
    try {
      this.onError(error);
    } catch {
      // Error reporting must not throw out of a stream event handler.
    }
  }
}
