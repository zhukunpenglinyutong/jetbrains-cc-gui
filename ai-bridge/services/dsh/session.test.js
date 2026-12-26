import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';

import {
  createSession,
  createWorkspace,
  history,
  prompt,
  sessionIdFromThread,
  threadIdForSession,
  workspaceIdFromCreate,
} from './session.js';
import { decodeFrame, encodeFrame } from './ws-client.js';

test('sessionIdFromThread strips the thread prefixes', () => {
  assert.equal(sessionIdFromThread('dsh:abc123'), 'abc123');
  assert.equal(sessionIdFromThread('dsh-pending-xyz'), 'xyz');
});

test('sessionIdFromThread passes through bare ids and trims', () => {
  assert.equal(sessionIdFromThread('abc123'), 'abc123');
  assert.equal(sessionIdFromThread('  dsh:abc  '), 'abc');
  assert.equal(sessionIdFromThread(''), '');
  assert.equal(sessionIdFromThread(null), '');
  assert.equal(sessionIdFromThread(undefined), '');
});

test('sessionIdFromThread only strips a leading prefix', () => {
  assert.equal(sessionIdFromThread('xxdsh:abc'), 'xxdsh:abc');
  assert.equal(sessionIdFromThread('dsh:dsh:abc'), 'dsh:abc');
});

test('DSH rejects line breaks in raw thread and host IDs', async () => {
  for (const id of ['\rs1', 'dsh:s1\n', 'dsh-pending-s1\r\n']) {
    assert.equal(sessionIdFromThread(id), '');
    const client = stubClient('modern', { 'session.create': { sessionId: id } });
    await assert.rejects(createSession(client, 'w1'), /sessionId/);
  }
});

test('threadIdForSession round-trips through sessionIdFromThread', () => {
  assert.equal(threadIdForSession('s1'), 'dsh:s1');
  assert.equal(sessionIdFromThread(threadIdForSession('s1')), 's1');
});

/** Minimal client double: records the logical calls the session layer makes. */
function stubClient(dialect, responses = {}) {
  const calls = [];
  return {
    dialect,
    origin: 'http://127.0.0.1:3080',
    calls,
    async call(method, payload) {
      calls.push({ method, payload });
      const response = responses[method];
      return typeof response === 'function' ? response(payload) : response;
    },
  };
}

test('a legacy session still binds through workspace.create', async () => {
  const client = stubClient('legacy', {
    'workspace.create': { workspace: { workspaceId: 'w1' } },
    'session.create': { sessionId: 's1' },
  });
  const workspace = await createWorkspace(client, 'D:/proj');
  assert.deepEqual(client.calls[0], { method: 'workspace.create', payload: { path: 'D:/proj' } });
  assert.equal(workspaceIdFromCreate(workspace), 'w1');
  await createSession(client, 'w1');
  assert.deepEqual(client.calls[1], { method: 'session.create', payload: { workspaceId: 'w1' } });
});

test('a modern session binds through workspace.create too', async () => {
  const client = stubClient('modern', {
    'workspace.create': { workspace: { workspaceId: 'w2' } },
    'session.create': { sessionId: 's2' },
  });
  const workspace = await createWorkspace(client, 'D:/proj');
  assert.deepEqual(client.calls[0], { method: 'workspace.create', payload: { path: 'D:/proj' } });
  assert.equal(workspaceIdFromCreate(workspace), 'w2');
  assert.equal(await createSession(client, 'w2'), 's2');
  assert.deepEqual(client.calls[1], { method: 'session.create', payload: { workspaceId: 'w2' } });
});

test('createSession never sends a bare cwd — that files the session under Ungrouped', async () => {
  const client = stubClient('modern', { 'session.create': { sessionId: 's3' } });
  assert.equal(await createSession(client, 'w3'), 's3');
  assert.ok(!('cwd' in client.calls[0].payload), 'the workspace, not the cwd, is the binding');
  await assert.rejects(() => createSession(client, ''), /workspaceId/);
  assert.equal(client.calls.length, 1, 'an unbound session is refused before any RPC');
});

test('createSession adopts an existing session into its workspace', async () => {
  const client = stubClient('modern', { 'session.create': { sessionId: 's4' } });
  assert.equal(await createSession(client, 'w4', ' s4 '), 's4');
  assert.deepEqual(client.calls[0], {
    method: 'session.create',
    payload: { workspaceId: 'w4', sessionId: 's4' },
  });
});

test('a modern prompt carries a client-minted requestId', async () => {
  const modern = stubClient('modern', { 'session.prompt': { accepted: true } });
  await prompt(modern, 's1', 'hello');
  const { payload } = modern.calls[0];
  assert.equal(payload.mode, 'queue');
  assert.match(payload.requestId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(payload.content, [{ type: 'text', text: 'hello' }]);

  const legacy = stubClient('legacy', { 'session.prompt': { accepted: true } });
  await prompt(legacy, 's1', 'hello');
  assert.equal(legacy.calls[0].payload.requestId, undefined);
});

test('a legacy history call keeps its own payload shape', async () => {
  const client = stubClient('legacy', { 'session.history': { events: [], hasMore: false } });
  await history(client, 's1', 20, 5);
  assert.deepEqual(client.calls[0], {
    method: 'session.history',
    payload: { sessionId: 's1', maxMessages: 20, beforeSeq: 5 },
  });
});


/** A modern host's mux that answers every `session/follow` with the newest record. */
async function followMux() {
  const sockets = new Set();
  const server = createServer();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    const accept = createHash('sha1')
      .update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (chunk) => {
      const frame = decodeFrame(chunk);
      if (frame?.opcode !== 1) {
        return;
      }
      const { streamId } = JSON.parse(frame.payload.toString('utf8'));
      const value = { type: 'snapshot', cursor: 'c1', records: [{ seq: 9 }], hasMore: true };
      socket.write(encodeFrame(1, Buffer.from(JSON.stringify({ type: 'item', streamId, value }))));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `ws://127.0.0.1:${server.address().port}/api/remote.mux`,
    close: () => {
      sockets.forEach((socket) => socket.destroy());
      server.close();
    },
  };
}

test('an earlier history page is still the page asked for after its cursor was evicted', async (t) => {
  const mux = await followMux();
  t.after(mux.close);
  const client = {
    ...stubClient('modern', { 'session.page': { records: [{ seq: 5 }], hasMore: false } }),
    muxUrl: () => mux.url,
    muxHeaders: () => ({}),
  };
  await history(client, 'long', 1);
  // 64 other first pages fill the cursor cache and push the first one out.
  for (let index = 0; index < 64; index += 1) {
    await history(client, `other-${index}`, 1);
  }
  const page = await history(client, 'long', 1, 9);
  assert.deepEqual(page, { events: [{ seq: 5 }], hasMore: false });
  assert.deepEqual(client.calls.map((call) => [call.method, call.payload.beforeSeq, call.payload.throughSeq]),
    [['session.page', 9, 'c1']]);
});
