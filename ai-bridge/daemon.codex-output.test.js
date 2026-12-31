import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = dirname(fileURLToPath(import.meta.url));
const daemonPath = resolve(here, 'daemon.js');
const peerScript = resolve(here, 'services/codex/testing/codex-stdio-peer.js');
const THREAD_ID = 'th-test-root-0001';

async function startDaemon() {
  const home = mkdtempSync(join(tmpdir(), 'ccgui-daemon-codex-output-'));
  const child = spawn(process.execPath, [daemonPath], {
    env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, '.codex') },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const messages = [];
  const entries = [];
  const waiting = new Set();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    messages.push(message);
    entries.push({ raw: line, message });
    for (const waiter of [...waiting]) {
      if (!waiter.predicate(message)) continue;
      waiting.delete(waiter);
      clearTimeout(waiter.timer);
      waiter.resolve(message);
    }
  });

  const waitFor = (predicate, timeoutMs = 12_000, label = 'daemon message') => {
    const found = messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolvePromise, rejectPromise) => {
      const waiter = { predicate, resolve: resolvePromise };
      waiter.timer = setTimeout(() => {
        waiting.delete(waiter);
        rejectPromise(new Error(`Timed out waiting for ${label}; stderr=${stderr.slice(-800)}`));
      }, timeoutMs);
      waiting.add(waiter);
    });
  };

  const send = (request) => child.stdin.write(`${JSON.stringify(request)}\n`);
  const close = async () => {
    for (const waiter of waiting) clearTimeout(waiter.timer);
    waiting.clear();
    lines.close();
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise(resolvePromise => setTimeout(resolvePromise, 2_000))]);
    rmSync(home, { recursive: true, force: true });
  };

  await waitFor(message => message.type === 'daemon' && message.event === 'ready', 12_000, 'daemon ready');
  return { child, home, messages, entries, send, waitFor, close, stderr: () => stderr };
}

function commandPrefix(scenario) {
  return [process.execPath, peerScript, '--scenario', scenario];
}

test('stalled stdout keeps approval prompts, resolutions, and final output order', { timeout: 20_000 }, async () => {
  const daemon = await startDaemon();
  try {
    const base = {
      channelId: 'stalled-approval-channel',
      sessionEpoch: 'epoch-1',
      cwd: daemon.home,
      codexCommandPrefix: commandPrefix('stalled-approval'),
    };
    daemon.child.stdout.pause();
    daemon.send({
      id: 'send-stalled',
      method: 'codex.send',
      params: { ...base, message: 'approve me', clientMessageId: 'cm-stalled', permissionMode: 'default' },
    });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 700));
    daemon.child.stdout.resume();

    const requested = await daemon.waitFor(message => message.type === 'daemon'
      && message.event === 'codex_event' && message.kind === 'interactionRequested', 12_000, 'approval prompt');
    assert.equal(requested.payload.method, 'item/commandExecution/requestApproval');
    const rpcId = requested.payload.rpcId;

    daemon.child.stdout.pause();
    daemon.send({
      id: 'reply-stalled',
      method: 'codex.respondInteraction',
      params: { ...base, rpcId, result: { decision: 'accept' } },
    });
    await new Promise(resolvePromise => setTimeout(resolvePromise, 150));
    daemon.child.stdout.resume();

    const resolved = await daemon.waitFor(message => message.type === 'daemon'
      && message.event === 'codex_event' && message.kind === 'interactionResolved', 12_000, 'interaction resolved');
    assert.equal(resolved.payload.requestId, rpcId);
    const sentDone = await daemon.waitFor(message => message.id === 'send-stalled' && message.done === true,
      15_000, 'stalled send completion');
    assert.equal(sentDone.success, true);
    const replyDone = await daemon.waitFor(message => message.id === 'reply-stalled' && message.done === true,
      12_000, 'approval reply completion');
    assert.equal(replyDone.success, true);

    const indexOf = predicate => daemon.messages.findIndex(predicate);
    const finalAnswer = indexOf(message => message.id === 'send-stalled'
      && typeof message.line === 'string' && message.line.startsWith('[MESSAGE] ')
      && message.line.includes('"codexItemId":"final-answer"'));
    const streamEnd = indexOf(message => message.id === 'send-stalled' && message.line === '[STREAM_END]');
    const messageEnd = indexOf(message => message.id === 'send-stalled'
      && typeof message.line === 'string' && message.line.startsWith('[MESSAGE_END]'));
    const doneIndex = indexOf(message => message.id === 'send-stalled' && message.done === true);
    assert.ok(finalAnswer >= 0 && finalAnswer < streamEnd, 'final answer precedes stream end');
    assert.ok(streamEnd < messageEnd, 'stream end precedes message end');
    assert.ok(messageEnd < doneIndex, 'message end precedes done success');
    const finalPayload = JSON.parse(daemon.messages[finalAnswer].line.slice('[MESSAGE] '.length));
    assert.match(finalPayload.message.content[0].text, /decision:accept/);
  } finally {
    await daemon.close();
  }
});

test('an undeliverable final answer cannot report done success', { timeout: 20_000 }, async () => {
  const daemon = await startDaemon();
  try {
    daemon.send({
      id: 'send-oversized',
      method: 'codex.send',
      params: {
        channelId: 'oversized-answer-channel',
        sessionEpoch: 'epoch-1',
        cwd: daemon.home,
        codexCommandPrefix: commandPrefix('oversized-answer'),
        message: 'answer too large',
        clientMessageId: 'cm-oversized',
        permissionMode: 'default',
      },
    });
    const done = await daemon.waitFor(message => message.id === 'send-oversized' && message.done === true,
      15_000, 'oversized answer failure');
    assert.equal(done.success, false);
    assert.equal(done.code, 'RESPONSE_TOO_LARGE');
    assert.ok(Buffer.byteLength(JSON.stringify(done), 'utf8') < 1_024);
    assert.equal(daemon.messages.filter(message => message.id === 'send-oversized' && message.done === true).length, 1);
    assert.equal(daemon.messages.some(message => typeof message.line === 'string'
      && Buffer.byteLength(message.line, 'utf8') > 8 * 1024 * 1024), false);

    daemon.send({ id: 'still-alive', method: 'heartbeat' });
    await daemon.waitFor(message => message.id === 'still-alive' && message.type === 'heartbeat', 5_000, 'heartbeat');
  } finally {
    await daemon.close();
  }
});

test('a rejected streaming snapshot is superseded only by a delivered completion', { timeout: 35_000 }, async () => {
  const daemon = await startDaemon();
  try {
    const base = {
      sessionEpoch: 'epoch-1',
      cwd: daemon.home,
    };
    daemon.send({
      id: 'snapshot-replaced',
      method: 'codex.send',
      params: {
        ...base,
        channelId: 'snapshot-replaced-channel',
        codexCommandPrefix: commandPrefix('oversized-snapshot-then-final'),
        message: 'replace the snapshot',
        clientMessageId: 'cm-snapshot-replaced',
        permissionMode: 'default',
      },
    });
    const replaced = await daemon.waitFor(message => message.id === 'snapshot-replaced' && message.done === true,
      25_000, 'superseded snapshot completion');
    assert.equal(replaced.success, true);
    const finalMessage = daemon.messages.filter(message => message.id === 'snapshot-replaced'
      && typeof message.line === 'string' && message.line.startsWith('[MESSAGE] ')
      && message.line.includes('"codexItemId":"oversized-snapshot-item"')).at(-1);
    assert.ok(finalMessage, 'the authoritative final answer was delivered');
    assert.equal(JSON.parse(finalMessage.line.slice('[MESSAGE] '.length)).message.content[0].text, 'final answer');
    assert.equal(daemon.messages.some(message => typeof message.line === 'string'
      && Buffer.byteLength(message.line, 'utf8') > 8 * 1024 * 1024), false);

    daemon.send({
      id: 'snapshot-unresolved',
      method: 'codex.send',
      params: {
        ...base,
        channelId: 'snapshot-unresolved-channel',
        codexCommandPrefix: commandPrefix('oversized-snapshot-only'),
        message: 'keep the snapshot unresolved',
        clientMessageId: 'cm-snapshot-unresolved',
        permissionMode: 'default',
      },
    });
    const unresolved = await daemon.waitFor(message => message.id === 'snapshot-unresolved' && message.done === true,
      25_000, 'unresolved snapshot failure');
    assert.equal(unresolved.success, false);
    assert.equal(unresolved.code, 'RESPONSE_TOO_LARGE');
    assert.equal(daemon.messages.filter(message => message.id === 'snapshot-replaced' && message.done === true).length, 1);
    assert.equal(daemon.messages.filter(message => message.id === 'snapshot-unresolved' && message.done === true).length, 1);
  } finally {
    await daemon.close();
  }
});

test('history paging and explicit oversized-history errors keep request ids in the daemon', { timeout: 30_000 }, async () => {
  const daemon = await startDaemon();
  try {
    daemon.send({
      id: 'history-page-1',
      method: 'codex.readHistoryPage',
      params: {
        channelId: 'large-history-channel',
        sessionEpoch: 'epoch-1',
        cwd: daemon.home,
        codexCommandPrefix: commandPrefix('large-history'),
        threadId: THREAD_ID,
        params: { limit: 30, cursor: null },
      },
    });
    const page = await daemon.waitFor(message => message.id === 'history-page-1' && message.done === true,
      20_000, 'large history page');
    assert.equal(page.success, true);
    assert.ok(page.result.messages.length > 0 && page.result.messages.length < 30);
    assert.equal(typeof page.result.cursor, 'string');
    assert.equal(page.result.partial, true);
    assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') < 8 * 1024 * 1024);

    daemon.send({
      id: 'history-too-large',
      method: 'codex.readHistoryPage',
      params: {
        channelId: 'huge-history-channel',
        sessionEpoch: 'epoch-1',
        cwd: daemon.home,
        codexCommandPrefix: commandPrefix('huge-single-history'),
        threadId: THREAD_ID,
        params: { limit: 30, cursor: null },
      },
    });
    const tooLarge = await daemon.waitFor(message => message.id === 'history-too-large' && message.done === true,
      20_000, 'oversized history error');
    assert.equal(tooLarge.success, false);
    assert.equal(tooLarge.code, 'RESPONSE_TOO_LARGE');
    assert.ok(Buffer.byteLength(JSON.stringify(tooLarge), 'utf8') < 1_024);
    assert.equal(daemon.messages.filter(message => message.id === 'history-page-1' && message.done === true).length, 1);
    assert.equal(daemon.messages.filter(message => message.id === 'history-too-large' && message.done === true).length, 1);
  } finally {
    await daemon.close();
  }
});

test('a 200-delta answer stays compact across the real daemon and keeps every character', { timeout: 15_000 }, async () => {
  const daemon = await startDaemon();
  try {
    const readyIndex = daemon.entries.findIndex(entry => entry.message.type === 'daemon'
      && entry.message.event === 'ready');
    daemon.send({
      id: 'burst-200',
      method: 'codex.send',
      params: {
        channelId: 'burst-agent-channel',
        sessionEpoch: 'epoch-1',
        cwd: daemon.home,
        codexCommandPrefix: commandPrefix('delta-burst'),
        message: 'agent-200',
        clientMessageId: 'cm-burst-agent',
        permissionMode: 'default',
      },
    });
    const done = await daemon.waitFor(message => message.id === 'burst-200' && message.done === true,
      12_000, 'burst answer completion');
    assert.equal(done.success, true);
    const doneIndex = daemon.entries.findIndex(entry => entry.message.id === 'burst-200'
      && entry.message.done === true);
    const entries = daemon.entries.slice(readyIndex + 1, doneIndex + 1);
    const outputBytes = entries.reduce((total, entry) => total + Buffer.byteLength(entry.raw + '\n', 'utf8'), 0);
    const snapshots = entries
      .filter(entry => entry.message.id === 'burst-200'
        && typeof entry.message.line === 'string' && entry.message.line.startsWith('[MESSAGE] '))
      .map(entry => JSON.parse(entry.message.line.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === 'burst-agent-200');
    assert.ok(snapshots.length <= 3, `expected at most 3 snapshots, got ${snapshots.length}`);
    assert.equal(snapshots.at(-1).message.content[0].text, 'x'.repeat(200));
    assert.ok(outputBytes < 30_000, `expected compact output, got ${outputBytes} bytes`);
  } finally {
    await daemon.close();
  }
});

test('sequential Codex capability probes can reuse a completed command ID', async () => {
  const daemon = await startDaemon();
  try {
    const probe = { id: 'reused', method: 'codex.getCapabilities', params: {} };
    const done = message => message.id === probe.id && message.done === true;
    daemon.send(probe);
    const first = await daemon.waitFor(done, 5_000, 'first capability receipt');
    daemon.send(probe);
    daemon.send({ ...probe, id: 'barrier' });
    await daemon.waitFor(message => message.id === 'barrier' && message.done === true);
    const receipts = daemon.messages.filter(done);
    assert.equal(receipts.length, 2);
    assert.equal(first.success, true);
    assert.equal(receipts[1].success, true);
  } finally {
    await daemon.close();
  }
});

test('sequential read-only history requests can reuse a completed command ID', { timeout: 15_000 }, async () => {
  const daemon = await startDaemon();
  try {
    const request = { id: 'history-reused', method: 'codex.readHistoryPage', params: {
      channelId: 'history-reuse-channel', sessionEpoch: 'epoch-1', cwd: daemon.home,
      codexCommandPrefix: commandPrefix('large-history'), threadId: THREAD_ID,
      params: { limit: 1, cursor: null },
    } };
    const done = message => message.id === request.id && message.done === true;
    daemon.send(request);
    const first = await daemon.waitFor(done, 10_000, 'first history receipt');
    daemon.send(request);
    const deadline = Date.now() + 10_000;
    while (daemon.messages.filter(done).length < 2 && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    const receipts = daemon.messages.filter(done);
    assert.equal(receipts.length, 2);
    assert.equal(first.success, true);
    assert.ok(receipts.every(receipt => receipt.success === true));
  } finally {
    await daemon.close();
  }
});

test('concurrent read-only commands each receive one done after stdout resumes', { timeout: 20_000 }, async () => {
  const daemon = await startDaemon();
  try {
    daemon.child.stdout.pause();
    const ids = ['read-a', 'read-b', 'read-c', 'read-d'];
    for (const id of ids) {
      daemon.send({ id, method: 'codex.readHistoryPage', params: {
        channelId: 'concurrent-read-channel', sessionEpoch: 'epoch-1', cwd: daemon.home,
        codexCommandPrefix: commandPrefix('large-history'), threadId: THREAD_ID,
        params: { limit: 1, cursor: null },
      } });
    }
    await new Promise(resolve => setTimeout(resolve, 300));
    daemon.child.stdout.resume();
    for (const id of ids) {
      const done = await daemon.waitFor(message => message.id === id && message.done === true,
        12_000, `completion for ${id}`);
      assert.equal(done.success, true);
      assert.equal(daemon.messages.filter(message => message.id === id && message.done === true).length, 1);
    }
  } finally {
    daemon.child.stdout.resume();
    await daemon.close();
  }
});

for (const mode of ['placeholder', 'late-bind', 'late-bind-empty', 'rejected-final', 'byte-cap', 'item-cap']) {
  test(`delivery boundary: ${mode}`, { timeout: 35_000 }, async () => {
    const daemon = await startDaemon();
    try {
      const stalled = mode.endsWith('-cap');
      if (stalled) daemon.child.stdout.pause();
      daemon.send({ id: mode, method: 'codex.send', params: {
        channelId: 'delivery-channel', sessionEpoch: 'epoch-1', cwd: daemon.home,
        codexCommandPrefix: commandPrefix('delivery-boundaries'), message: mode,
        clientMessageId: 'cm-delivery', permissionMode: 'default',
      } });
      if (stalled) {
        await new Promise(resolve => setTimeout(resolve, mode === 'item-cap' ? 9_000 : 3_000));
        daemon.child.stdout.resume();
      }
      const isDone = m => m.id === mode && m.done === true;
      if (mode === 'item-cap') {
        daemon.send({ id: 'probe', method: 'codex.getCapabilities', params: {} });
        await daemon.waitFor(m => m.id === 'probe' && m.done && m.success, 12_000, 'live capability probe');
      }
      const done = await daemon.waitFor(isDone, 10_000, mode + ' completion');
      assert.equal(daemon.messages.filter(isDone).length, 1);
      const snapshots = daemon.messages.filter(m => m.id === mode && m.line?.startsWith('[MESSAGE] '))
        .map(m => JSON.parse(m.line.slice('[MESSAGE] '.length))).filter(m => m.codexItemId === 'delivery-answer');
      const texts = snapshots.map(m => m.message.content[0].text);
      if (mode === 'placeholder') {
        assert.equal(done.aborted, true);
        assert.equal(texts.at(-1), 'first tail', JSON.stringify(texts));
      } else if (mode.startsWith('late-bind')) {
        assert.equal(done.success, true);
        assert.equal(texts[0], 'first');
        const final = mode === 'late-bind-empty' ? '' : 'correct';
        assert.equal(texts.at(-1), final, JSON.stringify(texts));
        assert.ok(texts.slice(texts.indexOf(final)).every(text => text === final));
      } else if (mode === 'rejected-final') {
        assert.equal(done.success, false);
        assert.equal(done.code, 'RESPONSE_TOO_LARGE');
      } else if (mode === 'byte-cap') {
        const started = daemon.messages.find(m => m.kind === 'operationQueued' && m.clientOperationId);
        assert.ok(started);
        assert.equal(texts.at(-1), 'small answer');
        await daemon.waitFor(m => m.kind === 'operationDone' && m.clientOperationId === started.clientOperationId,
          6_000, 'matching operationDone, Java success=' + done.success);
      } else if (done.success) {
        assert.equal(texts.at(-1), 'small answer');
      } else {
        assert.equal(done.code, 'OUTPUT_BACKPRESSURE');
      }
    } finally {
      daemon.child.stdout.resume();
      await daemon.close();
    }
  });
}

test('an oversized authoritative final can be replaced by a delivered authoritative correction', { timeout: 15_000 }, async () => {
  const daemon = await startDaemon();
  try {
    daemon.send({ id: 'authoritative-correction', method: 'codex.send', params: {
      channelId: 'delivery-channel', sessionEpoch: 'epoch-1', cwd: daemon.home,
      codexCommandPrefix: commandPrefix('delivery-boundaries'), message: 'authoritative-correction',
      clientMessageId: 'cm-correction', permissionMode: 'default',
    } });
    const done = await daemon.waitFor(message => message.id === 'authoritative-correction' && message.done === true,
      12_000, 'authoritative correction completion');
    assert.equal(done.success, true);
    assert.equal(daemon.messages.filter(message => message.id === 'authoritative-correction' && message.done).length, 1);
    const snapshots = daemon.messages.filter(message => message.id === 'authoritative-correction'
      && typeof message.line === 'string' && message.line.startsWith('[MESSAGE] '))
      .map(message => JSON.parse(message.line.slice('[MESSAGE] '.length)))
      .filter(message => message.codexItemId === 'delivery-answer');
    assert.equal(snapshots.at(-1).message.content[0].text, 'small correction');
    assert.equal(daemon.messages.some(message => typeof message.line === 'string'
      && Buffer.byteLength(message.line, 'utf8') > 8 * 1024 * 1024), false);
  } finally {
    await daemon.close();
  }
});

test('an interrupted turn with a rejected final body reports the output error without aborted', { timeout: 15_000 }, async () => {
  const daemon = await startDaemon();
  try {
    daemon.send({ id: 'interrupted-rejected-final', method: 'codex.send', params: {
      channelId: 'delivery-channel', sessionEpoch: 'epoch-1', cwd: daemon.home,
      codexCommandPrefix: commandPrefix('delivery-boundaries'), message: 'interrupted-rejected-final',
      clientMessageId: 'cm-interrupted-rejected', permissionMode: 'default',
    } });
    const done = await daemon.waitFor(message => message.id === 'interrupted-rejected-final' && message.done === true,
      12_000, 'interrupted rejected final completion');
    assert.equal(done.success, false);
    assert.equal(done.code, 'RESPONSE_TOO_LARGE');
    assert.equal(done.aborted, undefined, 'a real output failure must not be hidden behind aborted:true');
    assert.equal(daemon.messages.filter(message => message.id === 'interrupted-rejected-final' && message.done).length, 1);
    assert.equal(daemon.messages.some(message => typeof message.line === 'string'
      && Buffer.byteLength(message.line, 'utf8') > 8 * 1024 * 1024), false);
  } finally {
    await daemon.close();
  }
});

test('permanently closed stdout terminates the daemon instead of leaving requests pending', { timeout: 15_000 }, async () => {
  const daemon = await startDaemon();
  let timer;
  try {
    const exited = once(daemon.child, 'exit');
    daemon.child.stdout.destroy();
    daemon.send({ id: 'after-close', method: 'codex.getCapabilities', params: {} });
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => resolve({ timeout: true }), 8_000);
    });
    const outcome = await Promise.race([
      exited.then(([code, signal]) => ({ code, signal })),
      timeout,
    ]);
    clearTimeout(timer);
    assert.equal(outcome.timeout, undefined, 'daemon must exit on permanent stdout failure');
    assert.notEqual(outcome.code, 0);
  } finally {
    clearTimeout(timer);
    await daemon.close();
  }
});
