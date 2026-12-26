import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildOpenCodeArgs, sendMessage as sendOpenCode } from './opencode/message-service.js';
import { sendMessage as sendPi } from './pi/message-service.js';

// Replay CLI stdout through the actual senders without a provider installation.
function replay(t, key, events) {
  const dir = mkdtempSync(join(tmpdir(), 'marker-session-'));
  const windows = process.platform === 'win32';
  const bin = join(dir, windows ? 'fake.cmd' : 'fake');
  const file = join(dir, 'fake.jsonl');
  writeFileSync(file, events.map(event => JSON.stringify(event)).join('\n') + '\n');
  writeFileSync(bin, windows ? '@type "%~dp0fake.jsonl"\r\n' : '#!/bin/sh\ncat "$0".jsonl\n', { mode: 0o755 });
  const previous = process.env[key];
  process.env[key] = bin;
  t.after(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  return { dir, lines };
}

test('OpenCode keeps the current ID for the next turn when only tool data contains a valid ID', async t => {
  const { dir, lines } = replay(t, 'OPENCODE_BIN', [{
    type: 'tool_use', sessionID: 'ses_main\n',
    part: {
      type: 'tool', sessionID: 'ses_main\n', tool: 'lookup', callID: 'call_1',
      state: { status: 'completed', input: { sessionId: 'ses_other' }, output: 'ok' },
    },
  }]);
  await sendOpenCode('first', 'ses_main', dir);
  const markers = lines.filter(line => line.startsWith('[SESSION_ID] '));
  assert.deepEqual(markers, ['[SESSION_ID] ses_main']);
  const args = buildOpenCodeArgs({ message: 'next', sessionId: markers.at(-1).slice('[SESSION_ID] '.length) });
  assert.equal(args[args.indexOf('--session') + 1], 'ses_main');
  const blocks = lines
    .filter(line => line.startsWith('[MESSAGE] '))
    .map(line => JSON.parse(line.slice('[MESSAGE] '.length)).message.content[0]);
  assert.deepEqual(blocks.map(block => block.type), ['tool_use', 'tool_result']);
  assert.equal(blocks[0].input.sessionId, 'ses_other');
  assert.equal(blocks[1].content, 'ok');
});

test('Pi validates session events before trimming', async t => {
  const { dir, lines } = replay(t, 'PI_BIN', ['bad\n', '\rbad', ' good '].map(id => ({ type: 'session', id })));
  await sendPi('hello', '', dir);
  assert.deepEqual(lines.filter(line => line.startsWith('[SESSION_ID] ')), ['[SESSION_ID] good']);
});

test('an invalid resume ID fails the send instead of starting a fresh conversation', async t => {
  const { dir, lines } = replay(t, 'OPENCODE_BIN', [{ type: 'step_start', sessionID: 'unexpected' }]);
  await sendOpenCode('next', 'ses_main\n', dir);
  assert.deepEqual(lines.map(line => line.split(' ')[0]), [
    '[MESSAGE_START]', '[STREAM_START]', '[SEND_ERROR]', '[STREAM_END]', '[MESSAGE_END]',
  ]);
});
