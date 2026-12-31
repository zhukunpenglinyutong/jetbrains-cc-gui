import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { PassThrough, Writable } from 'node:stream';

import { DaemonOutputWriter, normalizeStdoutWriteArgs } from './daemon-output-writer.js';

class ControlledWritable extends Writable {
  constructor(highWaterMark = 1) {
    super({ highWaterMark });
    this.chunks = [];
    this.blocked = false;
    this.pendingCallbacks = [];
  }

  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    if (this.blocked) {
      this.pendingCallbacks.push(callback);
      return;
    }
    callback();
  }

  block() {
    this.blocked = true;
  }

  unblock() {
    this.blocked = false;
    for (const callback of this.pendingCallbacks.splice(0)) callback();
  }

  text() {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

function drainEventStream() {
  const stream = new PassThrough();
  const written = [];
  return {
    stream,
    written,
    write: (text, _encoding, callback) => {
      written.push(text);
      callback();
      return true;
    },
  };
}

test('writes complete NDJSON lines and reports byte statistics', () => {
  const stream = new ControlledWritable();
  const writer = new DaemonOutputWriter(stream);
  assert.deepEqual(writer.writeObject({ hello: '世界' }), {
    accepted: true, queued: false, bytes: Buffer.byteLength('{"hello":"世界"}\n', 'utf8'),
    projected: Buffer.byteLength('{"hello":"世界"}\n', 'utf8'), buffered: false,
  });
  assert.equal(stream.text(), '{"hello":"世界"}\n');
  assert.equal(writer.getStats().acceptedBytes, Buffer.byteLength('{"hello":"世界"}\n', 'utf8'));
  writer.close();
});

test('queues while stdout is blocked and writes each accepted line once after drain', async () => {
  const stream = new ControlledWritable(1);
  const writer = new DaemonOutputWriter(stream, { maxQueueBytes: 4096 });
  stream.block();

  const first = writer.writeObject({ line: 1 });
  const second = writer.writeObject({ line: 2 });
  const third = writer.writeObject({ line: 3 });
  assert.equal(first.accepted, true);
  assert.equal(first.buffered, true);
  assert.equal(second.queued, true);
  assert.equal(third.queued, true);
  assert.equal(writer.getStats().queuedBytes, 2 * Buffer.byteLength('{"line":2}\n', 'utf8'));

  stream.unblock();
  await writer.waitForIdle(1_000);
  assert.equal(stream.text(), '{"line":1}\n{"line":2}\n{"line":3}\n');
  assert.equal(writer.getStats().writtenItems, 3);
  assert.equal(writer.getStats().queuedBytes, 0);
  assert.ok(writer.getStats().drainCount >= 1);
  writer.close();
});

test('bounds projected queue bytes and reserves space only for small control messages', () => {
  const fixture = drainEventStream();
  let buffered = 40;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 50,
    controlReserveBytes: 30,
    maxLineBytes: 200,
  });

  const normal = writer.writeSerialized('x'.repeat(18)); // 19 bytes -> 40 + 19 = 59 > 50
  assert.equal(normal.accepted, false);
  assert.equal(normal.reason, 'queue_full');

  const control = writer.writeSerialized('c'.repeat(10), { priority: 'control' }); // 51 <= 80
  assert.equal(control.accepted, true);

  const largeControl = writer.writeSerialized('d'.repeat(50), { priority: 'control' }); // 91 > 80
  assert.equal(largeControl.accepted, false);
  assert.equal(largeControl.reason, 'queue_full');

  buffered = 0;
  writer.close();
});

test('enforces the default 64 MiB normal budget and 1 MiB control reserve boundary', () => {
  const fixture = drainEventStream();
  let buffered = 64 * 1024 * 1024;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
  });
  assert.equal(writer.writeObject({ line: 'normal' }).reason, 'queue_full',
    'normal messages stop at the 64 MiB budget');
  assert.equal(writer.writeObject({ line: 'control' }, { priority: 'control' }).accepted, true,
    'small control messages may use the 1 MiB reserve');
  buffered = 65 * 1024 * 1024;
  assert.equal(writer.writeObject({ line: 'control' }, { priority: 'control' }).reason, 'queue_full',
    'control messages stop once the normal budget and reserve are both full');
  buffered = 64 * 1024 * 1024 - 64;
  assert.equal(writer.writeObject({ line: 'fits' }).accepted, true);
  writer.close();
});

test('bounds queued item count independently of the byte budget', async () => {
  const stream = new ControlledWritable(1);
  const writer = new DaemonOutputWriter(stream, { maxQueueBytes: 1024 * 1024, maxQueueItems: 3 });
  stream.block();
  assert.equal(writer.writeObject({ n: 1 }).accepted, true);
  assert.equal(writer.writeObject({ n: 2 }).accepted, true);
  assert.equal(writer.writeObject({ n: 3 }).accepted, true);
  assert.equal(writer.writeObject({ n: 4 }).accepted, true);
  const rejected = writer.writeObject({ n: 5 });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, 'queue_full');
  assert.equal(writer.getStats().queuedQueueItems, 3);
  stream.unblock();
  await writer.waitForIdle(1_000);
  assert.equal(stream.text(), '{"n":1}\n{"n":2}\n{"n":3}\n{"n":4}\n');
  assert.equal(writer.getStats().queuedQueueItems, 0);
  writer.close();
});

test('drains a large short-message backlog in FIFO order with bounded queue state', async () => {
  const stream = new ControlledWritable(1);
  const writer = new DaemonOutputWriter(stream, { maxQueueBytes: 16 * 1024 * 1024 });
  stream.block();
  const count = 5_000;
  for (let index = 0; index < count; index += 1) {
    assert.equal(writer.writeObject({ index }).accepted, true);
  }
  assert.equal(stream.chunks.length, 1, 'only the first message is handed to the blocked stream');
  assert.equal(writer.getStats().queuedQueueItems, count - 1);
  stream.unblock();
  assert.equal(await writer.waitForIdle(5_000), true);
  assert.equal(stream.chunks.length, count);
  assert.equal(stream.text(), Array.from({ length: count }, (_, index) => `{"index":${index}}\n`).join(''));
  assert.equal(writer.getStats().queuedQueueItems, 0);
  writer.close();
});

test('limits lines by UTF-8 bytes rather than JavaScript string length', () => {
  const fixture = drainEventStream();
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => 0,
    maxLineBytes: 14,
  });

  const tooLarge = writer.writeObject({ s: '中文' }); // 15 bytes including newline
  assert.equal(tooLarge.accepted, false);
  assert.equal(tooLarge.reason, 'line_too_large');
  assert.equal(writer.writeSerialized('ok').accepted, true);
  writer.close();
});

test('line size includes the explicit newline and multi-byte characters', () => {
  const fixture = drainEventStream();
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => 0,
    maxLineBytes: Buffer.byteLength('hi\n', 'utf8'),
  });
  assert.equal(writer.writeSerialized('hi\n').accepted, true);
  const emoji = writer.writeSerialized('😀'); // 4 bytes + newline > 3
  assert.equal(emoji.accepted, false);
  assert.equal(emoji.reason, 'line_too_large');
  writer.close();
});

test('writeObjectWhenReady waits for drain without growing the queue', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    controlReserveBytes: 20,
  });

  let settled = false;
  const pending = writer.writeObjectWhenReady({ answer: 'x'.repeat(10) }, { timeoutMs: 1_000 });
  pending.then(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false, 'the large response waits instead of bypassing the budget');
  assert.equal(fixture.written.length, 0);

  buffered = 0;
  fixture.stream.emit('drain');
  const result = await pending;
  assert.equal(result.accepted, true);
  assert.equal(fixture.written.length, 1);
  assert.equal(fixture.written[0], '{"answer":"xxxxxxxxxx"}\n');
  writer.close();
});

test('small control messages can use reserve while a large final response waits', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    controlReserveBytes: 20,
  });

  const finalResponse = writer.writeObjectWhenReady({ result: 'x'.repeat(10) }, { timeoutMs: 1_000 });
  const control = writer.writeObject({ k: 1 }, { priority: 'control' });
  assert.equal(control.accepted, true);
  assert.equal(fixture.written.length, 1);

  buffered = 0;
  fixture.stream.emit('drain');
  assert.equal((await finalResponse).accepted, true);
  assert.equal(fixture.written.length, 2);
  writer.close();
});

test('waiting responses are bounded by total waiter bytes', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    maxWaiterBytes: 12,
  });
  const first = writer.writeObjectWhenReady({ a: 1 }, { timeoutMs: 1_000 });
  const second = await writer.writeObjectWhenReady({ b: 2 }, { timeoutMs: 1_000 });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'waiter_limit');
  buffered = 0;
  fixture.stream.emit('drain');
  assert.equal((await first).accepted, true);
  writer.close();
});

test('waiting admission rejects before serializing once waiter slots are full', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    maxWaiters: 1,
    maxWaiterBytes: 100,
  });
  const first = writer.writeObjectWhenReady({ a: 1 }, { timeoutMs: 1_000 });
  const circular = {};
  circular.self = circular;
  const second = await writer.writeObjectWhenReady(circular, { timeoutMs: 1_000 });
  assert.equal(second.accepted, false);
  assert.equal(second.reason, 'waiter_limit');
  buffered = 0;
  fixture.stream.emit('drain');
  assert.equal((await first).accepted, true);
  writer.close();
});

test('many concurrent waiters stay bounded and release the queue after drain', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    controlReserveBytes: 20,
    maxWaiters: 4,
    maxWaiterBytes: 200,
  });
  const pending = Array.from({ length: 100 }, (_, index) =>
    writer.writeObjectWhenReady({ index, text: 'x'.repeat(5) }, { timeoutMs: 5_000 }));
  await new Promise(resolvePromise => setImmediate(resolvePromise));
  assert.ok(writer.getStats().queuedWaiters <= 4);
  assert.ok(writer.getStats().waiterBytes <= 200);
  buffered = 0;
  fixture.stream.emit('drain');
  const results = await Promise.all(pending);
  assert.equal(results.filter(result => result.accepted).length, 4);
  assert.equal(results.filter(result => result.reason === 'waiter_limit').length, 96);
  assert.equal(writer.getStats().queuedWaiters, 0);
  assert.equal(writer.getStats().waiterBytes, 0);
  assert.equal(fixture.written.length, 4);
  writer.close();
});

test('writeSerializedWhenReady waits for drain and writes the prepared line once', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
  });
  const pending = writer.writeSerializedWhenReady('{"answer":"ok"}', { timeoutMs: 1_000 });
  assert.equal(fixture.written.length, 0);
  buffered = 0;
  fixture.stream.emit('drain');
  const result = await pending;
  assert.equal(result.accepted, true);
  assert.equal(fixture.written.length, 1);
  assert.equal(fixture.written[0], '{"answer":"ok"}\n');
  writer.close();
});

test('synchronous write exceptions reject without invoking the write callback', async () => {
  const { EventEmitter } = await import('node:events');
  class ThrowingStream extends EventEmitter {
    constructor() {
      super();
      this.writableLength = 0;
      this.destroyed = false;
      this.writableEnded = false;
    }
    write() {
      throw new Error('sync failure');
    }
  }
  const stream = new ThrowingStream();
  const writer = new DaemonOutputWriter(stream);
  const callbacks = [];
  const result = writer.writeObject({ line: 1 }, { onWritten: error => callbacks.push(error) });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'stream_error');
  assert.equal(result.callbackCalled, false);
  assert.equal(callbacks.length, 0);
  assert.equal(writer.getStats().closed, true);
  assert.equal(stream.listenerCount('drain'), 0);
  assert.equal(stream.listenerCount('error'), 0);
});

test('synchronous write callback errors invoke onWritten exactly once', async () => {
  const { EventEmitter } = await import('node:events');
  class FailingCallbackStream extends EventEmitter {
    constructor() {
      super();
      this.writableLength = 0;
      this.destroyed = false;
      this.writableEnded = false;
    }
    write(_text, _encoding, callback) {
      callback(new Error('callback failure'));
      return false;
    }
  }
  const stream = new FailingCallbackStream();
  const writer = new DaemonOutputWriter(stream);
  const callbacks = [];
  const result = writer.writeObject({ line: 1 }, { onWritten: error => callbacks.push(error) });
  assert.equal(result.accepted, false);
  assert.equal(result.reason, 'stream_error');
  assert.equal(result.callbackCalled, true);
  assert.equal(callbacks.length, 1);
  assert.match(callbacks[0].message, /callback failure/);
  assert.equal(writer.getStats().closed, true);
});

test('asynchronous write callback errors fail the writer and invoke onWritten once', async () => {
  const { EventEmitter } = await import('node:events');
  class DelayedFailureStream extends EventEmitter {
    constructor() {
      super();
      this.writableLength = 10;
      this.destroyed = false;
      this.writableEnded = false;
      this.pending = null;
    }
    write(_text, _encoding, callback) {
      this.pending = callback;
      return false;
    }
  }
  const stream = new DelayedFailureStream();
  const writer = new DaemonOutputWriter(stream);
  const callbacks = [];
  const result = writer.writeObject({ line: 1 }, { onWritten: error => callbacks.push(error) });
  assert.equal(result.accepted, true);
  assert.equal(result.buffered, true);
  stream.pending(new Error('delayed failure'));
  assert.equal(callbacks.length, 1);
  assert.match(callbacks[0].message, /delayed failure/);
  assert.equal(writer.getStats().closed, true);
});

test('stdout write argument normalization accepts buffers, encodings, and callback-only calls', () => {
  const callback = () => {};
  assert.deepEqual(normalizeStdoutWriteArgs('text', callback), {
    text: 'text', encoding: 'utf8', callback,
  });
  assert.deepEqual(normalizeStdoutWriteArgs(Buffer.from('世界'), 'utf8', callback), {
    text: '世界', encoding: 'utf8', callback,
  });
  assert.deepEqual(normalizeStdoutWriteArgs(new TextEncoder().encode('😀'), callback), {
    text: '😀', encoding: 'utf8', callback,
  });
  assert.throws(() => normalizeStdoutWriteArgs(123), TypeError);
});

test('stream errors clear queued callbacks, waiters and idle checks without rewriting', async () => {
  const { EventEmitter } = await import('node:events');
  class FakeStream extends EventEmitter {
    constructor() {
      super();
      this.writableLength = 0;
      this.destroyed = false;
      this.writableEnded = false;
      this.written = [];
    }
    write(text, _encoding, callback) {
      this.written.push(text);
      this.writableLength = 10;
      callback?.();
      return false;
    }
  }
  const stream = new FakeStream();
  const writer = new DaemonOutputWriter(stream, { maxQueueBytes: 20, controlReserveBytes: 20 });
  const callbackErrors = [];
  writer.writeObject({ line: 1 });
  writer.writeObject({ line: 2 }, { priority: 'control', onWritten: (error) => callbackErrors.push(error) });
  const waiter = writer.writeObjectWhenReady({ line: 3 }, { timeoutMs: 1_000 });
  const idle = writer.waitForIdle(1_000);

  stream.emit('error', new Error('stdout broke'));
  const waiterResult = await waiter;
  assert.equal(waiterResult.accepted, false);
  assert.equal(waiterResult.reason, 'closed');
  assert.equal(await idle, false);
  assert.equal(callbackErrors.length, 1);
  assert.match(callbackErrors[0].message, /stdout broke/);
  assert.equal(writer.getStats().closed, true);
  assert.equal(stream.listenerCount('drain'), 0);
  assert.equal(stream.listenerCount('error'), 0);
});

test('waitForIdle shares the single drain listener and resolves after buffered data flushes', async () => {
  const stream = new ControlledWritable(1);
  const writer = new DaemonOutputWriter(stream);
  stream.block();
  writer.writeObject({ line: 1 });
  const first = writer.waitForIdle(1_000);
  const second = writer.waitForIdle(1_000);
  assert.equal(stream.listenerCount('drain'), 1);
  stream.unblock();
  assert.deepEqual(await Promise.all([first, second]), [true, true]);
  assert.equal(stream.listenerCount('drain'), 1);
  writer.close();
});

test('serialization failures and closed writers are rejected without writing', () => {
  const fixture = drainEventStream();
  const writer = new DaemonOutputWriter(fixture.stream, { write: fixture.write });
  const circular = {};
  circular.self = circular;
  const failed = writer.writeObject(circular);
  assert.equal(failed.accepted, false);
  assert.equal(failed.reason, 'serialize_error');
  writer.close();
  const closed = writer.writeObject({ ok: true });
  assert.equal(closed.accepted, false);
  assert.equal(closed.reason, 'closed');
  assert.equal(fixture.written.length, 0);
});

const nextImmediate = () => new Promise(resolve => setImmediate(resolve));

test('real Writable async callback errors are handled once without an unhandled error event', async () => {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      setImmediate(() => callback(new Error('EPIPE injected')));
    },
  });
  const errors = [];
  const written = [];
  const writer = new DaemonOutputWriter(stream, { onError: error => errors.push(error) });
  const result = writer.writeObject({ id: 'example', line: 'answer' }, {
    onWritten: error => written.push(error),
  });
  assert.equal(result.accepted, true);
  await nextImmediate();
  await nextImmediate();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /EPIPE injected/);
  assert.equal(written.length, 1);
  assert.match(written[0].message, /EPIPE injected/);
  assert.equal(writer.getStats().closed, true);
  assert.equal(stream.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('drain'), 0);
});

test('real Writable synchronous callback errors settle queued work and waiters once', async () => {
  let pendingWrite = null;
  const stream = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      pendingWrite = callback;
    },
  });
  const errors = [];
  const queuedErrors = [];
  const writer = new DaemonOutputWriter(stream, {
    onError: error => errors.push(error),
    maxQueueBytes: 30,
  });
  writer.writeObject({ line: 'x' });
  writer.writeObject({ line: 'x' }, { onWritten: error => queuedErrors.push(error) });
  const waiter = writer.writeObjectWhenReady({ line: 'x' }, { timeoutMs: 5_000 });
  const idle = writer.waitForIdle(5_000);
  pendingWrite(new Error('queued EPIPE'));
  const waiterResult = await waiter;
  assert.equal(waiterResult.accepted, false);
  assert.equal(waiterResult.reason, 'closed');
  assert.equal(await idle, false);
  await nextImmediate();
  await nextImmediate();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /queued EPIPE/);
  assert.equal(queuedErrors.length, 1);
  assert.match(queuedErrors[0].message, /queued EPIPE/);
  assert.equal(writer.getStats().closed, true);
  assert.equal(stream.listenerCount('error'), 0);
});

test('real Writable callback error followed by close fails once and cleans all listeners', async () => {
  const stream = new Writable({
    write(_chunk, _encoding, callback) {
      callback(new Error('immediate EPIPE'));
    },
  });
  const errors = [];
  const written = [];
  const writer = new DaemonOutputWriter(stream, { onError: error => errors.push(error) });
  writer.writeObject({ line: 'first' }, { onWritten: error => written.push(error) });
  await nextImmediate();
  await nextImmediate();
  assert.equal(errors.length, 1);
  assert.equal(written.length, 1);
  assert.equal(writer.getStats().closed, true);
  assert.equal(stream.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('drain'), 0);
});

test('real Writable destroy(error) clears queued callbacks, waiters, and listeners', async () => {
  const stream = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, _callback) {
      // Keep the write pending until destroy(error) aborts the stream.
    },
  });
  const errors = [];
  const queuedErrors = [];
  const writer = new DaemonOutputWriter(stream, {
    onError: error => errors.push(error),
    maxQueueBytes: 30,
  });
  writer.writeObject({ line: 'x' });
  writer.writeObject({ line: 'x' }, { onWritten: error => queuedErrors.push(error) });
  const waiter = writer.writeObjectWhenReady({ line: 'x' }, { timeoutMs: 5_000 });
  const idle = writer.waitForIdle(5_000);
  stream.destroy(new Error('destroyed'));
  const waiterResult = await waiter;
  assert.equal(waiterResult.accepted, false);
  assert.equal(waiterResult.reason, 'closed');
  assert.equal(await idle, false);
  await nextImmediate();
  await nextImmediate();
  assert.equal(errors.length, 1);
  assert.match(errors[0].message, /destroyed/);
  assert.equal(queuedErrors.length, 1);
  assert.equal(writer.getStats().closed, true);
  assert.equal(stream.listenerCount('error'), 0);
  assert.equal(stream.listenerCount('drain'), 0);
});

test('real Writable callback errors do not terminate an isolated process', () => {
  const moduleUrl = new URL('./daemon-output-writer.js', import.meta.url).href;
  const script = `
    import { Writable } from 'node:stream';
    import { DaemonOutputWriter } from ${JSON.stringify(moduleUrl)};
    const stream = new Writable({
      write(chunk, encoding, callback) {
        setImmediate(() => callback(new Error('EPIPE injected')));
      },
    });
    const writer = new DaemonOutputWriter(stream, { onError: () => {} });
    writer.writeObject({ id: 'example', line: 'answer' });
    setTimeout(() => console.log('WRITER_OK'), 50);
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5_000,
  });
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  assert.match(result.stdout, /WRITER_OK/);
  assert.doesNotMatch(result.stderr, /Unhandled 'error' event|EPIPE injected/);
});

test('reserves item slots for small control messages after the normal queue reaches maxQueueItems', async () => {
  const stream = new ControlledWritable(1);
  stream.block();
  const writer = new DaemonOutputWriter(stream, {
    maxQueueBytes: 1024 * 1024,
    maxQueueItems: 2,
    controlReserveItems: 2,
    controlReserveBytes: 100,
  });
  assert.equal(writer.writeObject({ n: 1 }).accepted, true);
  assert.equal(writer.writeObject({ n: 2 }).accepted, true);
  assert.equal(writer.writeObject({ n: 3 }).accepted, true);
  const normalRejected = writer.writeObject({ n: 4 });
  assert.equal(normalRejected.accepted, false);
  assert.equal(normalRejected.reason, 'queue_full');
  assert.equal(normalRejected.limitKind, 'items');
  assert.equal(writer.writeObject({ c: 1 }, { priority: 'control' }).accepted, true);
  assert.equal(writer.writeObject({ c: 2 }, { priority: 'control' }).accepted, true);
  const controlRejected = writer.writeObject({ c: 3 }, { priority: 'control' });
  assert.equal(controlRejected.accepted, false);
  assert.equal(controlRejected.reason, 'queue_full');
  assert.equal(writer.getStats().queuedControlItems, 2);
  stream.unblock();
  assert.equal(await writer.waitForIdle(1_000), true);
  assert.equal(stream.text(), '{"n":1}\n{"n":2}\n{"n":3}\n{"c":1}\n{"c":2}\n');
  writer.close();
});

test('durable terminal waiters ignore ordinary timeout and deliver once on drain', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    controlReserveBytes: 20,
    maxDurableWaiters: 2,
    maxDurableWaiterBytes: 100,
  });
  let settled = false;
  const pending = writer.writeSerializedWhenReady('{"id":"done-1","done":true}', {
    priority: 'control', durable: true, timeoutMs: 10,
  }).then(result => { settled = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(settled, false, 'durable terminal delivery must not expire on an ordinary timeout');
  assert.equal(writer.getStats().durableWaiters, 1);
  buffered = 0;
  fixture.stream.emit('drain');
  const result = await pending;
  assert.equal(result.accepted, true);
  assert.equal(fixture.written.length, 1);
  assert.equal(fixture.written[0], '{"id":"done-1","done":true}\n');
  fixture.stream.emit('drain');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fixture.written.length, 1, 'repeated drain must not duplicate accepted data');
  writer.close();
});

test('durable terminal waiters expose explicit record and waiter capacity limits', async () => {
  const fixture = drainEventStream();
  let buffered = 100;
  const writer = new DaemonOutputWriter(fixture.stream, {
    write: fixture.write,
    getWritableLength: () => buffered,
    maxQueueBytes: 100,
    controlReserveBytes: 0,
    maxDurableWaiters: 2,
    maxDurableWaiterBytes: 30,
  });
  const first = writer.writeSerializedWhenReady('x'.repeat(20), { priority: 'control', durable: true });
  const tooLarge = await writer.writeSerializedWhenReady('y'.repeat(30), { priority: 'control', durable: true });
  assert.equal(tooLarge.accepted, false);
  assert.equal(tooLarge.reason, 'terminal_record_too_large');
  const second = writer.writeSerializedWhenReady('z'.repeat(5), { priority: 'control', durable: true });
  const overCount = await writer.writeSerializedWhenReady('q'.repeat(2), { priority: 'control', durable: true });
  assert.equal(overCount.accepted, false);
  assert.equal(overCount.reason, 'terminal_capacity');
  buffered = 0;
  fixture.stream.emit('drain');
  assert.equal((await first).accepted, true);
  assert.equal((await second).accepted, true);
  assert.equal(fixture.written.length, 2);
  writer.close();
});
