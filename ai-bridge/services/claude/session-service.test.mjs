import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  buildSessionMessagesPayload,
  buildSessionMessagesPagePayload,
  extractSessionTitle,
  forEachJsonlLineSync,
  getLatestUserMessage,
  isUserTextMessage,
  isInterruptionMarker,
  loadSessionHistory,
  rewriteSteeredQueuedCommand,
  __setSteerLedgerBaseDir,
} from './session-service.js';
import { getClaudeProjectKey, getClaudeProjectSessionFilePath } from '../../utils/path-utils.js';
import { appendSteer, __testing as steerLedgerTesting } from './steer-ledger.js';


test('persistJsonlMessage and loadSessionHistory keep using a legacy symlink-keyed session', () => {
  const realDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-legacy-real-'));
  const linkDir = `${realDir}-link`;
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-legacy-home-'));
  try {
    try {
      fs.symlinkSync(realDir, linkDir, 'dir');
    } catch {
      return;
    }

    const pathUtilsUrl = new URL('../../utils/path-utils.js', import.meta.url).href;
    const sessionServiceUrl = new URL('./session-service.js', import.meta.url).href;
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const { getClaudeProjectSessionFileCandidates } = await import(${JSON.stringify(pathUtilsUrl)});
      const { persistJsonlMessage, loadSessionHistory } = await import(${JSON.stringify(sessionServiceUrl)});
      const sessionId = 'legacy-session';
      const cwd = ${JSON.stringify(linkDir)};
      const candidates = getClaudeProjectSessionFileCandidates(sessionId, cwd);
      assert.equal(candidates.length, 2);
      fs.mkdirSync(path.dirname(candidates[1]), { recursive: true });
      fs.writeFileSync(candidates[1], [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'old prompt' } }),
        JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'old answer' } }),
      ].join('\\n') + '\\n');
      persistJsonlMessage(sessionId, cwd, {
        type: 'user',
        message: { content: 'new prompt' },
      });
      assert.equal(fs.existsSync(candidates[0]), false);
      assert.deepEqual(
        loadSessionHistory(sessionId, cwd).map((message) => message.content),
        ['old prompt', 'old answer'],
      );
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome },
      encoding: 'utf8',
      timeout: 30000,
    });
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(realDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload reports a missing session file separately from empty history', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const missing = path.join(tempDir, 'does-not-exist.jsonl');
    assert.deepEqual(buildSessionMessagesPayload(missing), {
      success: false,
      missing: true,
      error: 'Session history file not found',
      messages: [],
    });

    const empty = path.join(tempDir, 'empty.jsonl');
    fs.writeFileSync(empty, '');
    assert.deepEqual(buildSessionMessagesPayload(empty), {
      success: true,
      messages: [],
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload rejects a malformed history tail instead of returning partial success', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'run it' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { role: 'assistant', content: [
        { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } },
      ] } }),
      '{"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"tool_result"',
    ].join('\n') + '\n');

    assert.deepEqual(buildSessionMessagesPayload(file), {
      success: false,
      incomplete: true,
      error: 'Session history is incomplete: the history file is still being written; keeping the live transcript intact',
      messages: [],
    });
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload keeps history usable when a stale interior line is malformed', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    // The damaged line is followed by valid rows, so the file is not being
    // written: this is permanent corruption, not a partial append.
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'run it' } }),
      '{"type":"assistant","uuid":"broken',
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { role: 'assistant', content: 'done' } }),
    ].join('\n') + '\n');

    const result = buildSessionMessagesPayload(file);
    assert.equal(result.success, true);
    assert.equal(result.incomplete, undefined);
    assert.equal(result.messages.length, 2);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload still reports incomplete when a torn tail follows interior damage', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    // Interior corruption AND an unterminated last line. malformedTail is decided
    // by the last non-blank line alone, so the valid row in between must not let
    // a truncated tail pass as a complete history.
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'run it' } }),
      '{"type":"assistant","uuid":"broken',
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { role: 'assistant', content: 'done' } }),
      '{"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"tool_result"',
    ].join('\n') + '\n');

    const result = buildSessionMessagesPayload(file);
    assert.equal(result.success, false);
    assert.equal(result.incomplete, true);
    assert.deepEqual(result.messages, []);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getLatestUserMessage reports incomplete when a torn tail follows interior damage', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-project-'));
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-home-'));
  try {
    const sessionServiceUrl = new URL('./session-service.js', import.meta.url).href;
    const pathUtilsUrl = new URL('../../utils/path-utils.js', import.meta.url).href;
    // Runs in a child process: getLatestUserMessage answers by writing its JSON
    // to stdout, and in-process stdout is already owned by the test runner's TAP
    // stream. The child also gets an isolated HOME so the project path resolves
    // under its own temp directory.
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const { getClaudeProjectSessionFilePath } = await import(${JSON.stringify(pathUtilsUrl)});
      const { getLatestUserMessage } = await import(${JSON.stringify(sessionServiceUrl)});
      const projectDir = ${JSON.stringify(projectDir)};
      const file = getClaudeProjectSessionFilePath('session-1', projectDir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      // A valid row sits between the interior corruption and the torn tail. The
      // torn-tail flag must be decided by the LAST malformed line only: a sticky
      // "saw a valid line after malformed" flag would report this file as merely
      // interior-damaged and hand the caller a truncated tail as a real message.
      fs.writeFileSync(file, [
        JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } }),
        '{"type":"assistant","uuid":"broken',
        JSON.stringify({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'latest real prompt' } }),
        '{"type":"user","uuid":"u3","message":{"role":"user","content":[{"type":"text","text":"torn',
      ].join('\\n') + '\\n');

      // Capture the payload the service writes, then emit it as the child's
      // only stdout line so the parent can parse it directly.
      const chunks = [];
      process.stdout.write = (chunk, encoding, callback) => {
        chunks.push(typeof chunk === 'string' ? chunk : chunk.toString());
        if (typeof callback === 'function') callback();
        return true;
      };
      await getLatestUserMessage('session-1', projectDir);
      fs.writeSync(1, chunks.join(''));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome },
      encoding: 'utf8',
      timeout: 30000,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const payload = JSON.parse(output.trim());
    assert.equal(payload.success, false);
    assert.equal(payload.incomplete, true);
    assert.equal(payload.message, null);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('loadSessionHistory keeps whatever complete lines exist instead of blocking on a torn tail', () => {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-project-'));
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-home-'));
  try {
    // Home resolution is cached, and Windows reads USERPROFILE. Isolate both
    // before importing the modules so this regression never writes real history.
    const script = `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      const { getClaudeProjectSessionFilePath } = await import(${JSON.stringify(new URL('../../utils/path-utils.js', import.meta.url).href)});
      const { loadSessionHistory } = await import(${JSON.stringify(new URL('./session-service.js', import.meta.url).href)});
      const projectDir = ${JSON.stringify(projectDir)};
      const file = getClaudeProjectSessionFilePath('session-1', projectDir);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const lines = [
        JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'first' } }),
        JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', message: { role: 'assistant', content: 'answer' } }),
        '{"type":"user","uuid":"u2","message":{"role":"user","content":[{"type":"tool_result"',
      ];
      fs.writeFileSync(file, lines.join(String.fromCharCode(10)) + String.fromCharCode(10));
      assert.deepEqual(loadSessionHistory('session-1', projectDir), [
        { role: 'user', content: 'first' }, { role: 'assistant', content: 'answer' },
      ]);
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, HOME: tempHome, USERPROFILE: tempHome }, stdio: 'pipe',
    });
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload rewrites a queued_command attachment carrier into a user message', () => {
  // A background Agent's terminal report can land as a queued_command
  // attachment rather than a user message. Java's MessageParser drops
  // non-user/assistant rows, so the reader must reshape it into a user message
  // or the subagent card stays stuck on the launch ack text after a reload.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    const xml = '<task-notification>\n<tool-use-id>toolu_att</tool-use-id>\n<status>completed</status>\n<result>the report</result>\n</task-notification>';
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({
        type: 'attachment',
        attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: xml },
      }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'ok' } }),
    ].join('\n') + '\n');

    const { success, messages } = buildSessionMessagesPayload(file);
    assert.equal(success, true);
    // The attachment row is reshaped into a user message carrying the XML, so
    // it survives MessageParser's user/assistant-only filter and reaches the
    // frontend's collectTaskEventsFromMessages.
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[1], {
      type: 'user',
      message: { role: 'user', content: xml },
    });
    // User-message and assistant rows pass through unchanged.
    assert.equal(messages[0].type, 'user');
    assert.equal(messages[2].type, 'assistant');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload keeps a parent-linked queued command attachment on the effective chain', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    const xml = '<task-notification>do the thing</task-notification>';
    fs.writeFileSync(file, [
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        timestamp: '2026-01-01T10:00:00Z',
        message: { role: 'user', content: 'start' },
      }),
      JSON.stringify({
        type: 'assistant',
        uuid: 'a1',
        parentUuid: 'u1',
        timestamp: '2026-01-01T10:00:01Z',
        message: { role: 'assistant', content: 'working' },
      }),
      JSON.stringify({
        type: 'attachment',
        uuid: 'attachment-1',
        parentUuid: 'a1',
        timestamp: '2026-01-01T10:00:02Z',
        attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: xml },
      }),
    ].join('\n') + '\n');

    const { messages } = buildSessionMessagesPayload(file);
    assert.deepEqual(messages.map((message) => message.message.content), ['start', 'working', xml]);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload leaves a non-task-notification queued_command attachment untouched', () => {
  // An enqueued user prompt is also a queued_command attachment but not a
  // task-notification carrier; it must not be rewritten into a user message.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    const queuedPrompt = {
      type: 'attachment',
      attachment: { type: 'queued_command', commandMode: 'user-prompt', prompt: 'do something' },
    };
    fs.writeFileSync(file, JSON.stringify(queuedPrompt) + '\n');

    const { messages } = buildSessionMessagesPayload(file);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'attachment');
    assert.equal(messages[0].attachment.commandMode, 'user-prompt');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload drops the CLI interruption marker rows', () => {
  // The CLI persists synthetic "[Request interrupted by user]" user rows when
  // a turn is aborted. They are turn-abort bookkeeping, not real input: if
  // they reach the chat they render as a phantom user message, and their uuid
  // hijacks getLatestUserMessage so the rewind uuid-sync starves the user's
  // real last message. Both marker variants must be dropped.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'hi' } }),
      JSON.stringify({ type: 'user', uuid: 'u2', message: { role: 'user', content: '[Request interrupted by user]' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'ok' } }),
      JSON.stringify({ type: 'user', uuid: 'u3', message: { role: 'user', content: '[Request interrupted by user for tool use]' } }),
    ].join('\n') + '\n');

    const { success, messages } = buildSessionMessagesPayload(file);
    assert.equal(success, true);
    assert.deepEqual(messages.map((m) => m.uuid), ['u1', undefined]);
    assert.equal(messages[0].type, 'user');
    assert.equal(messages[1].type, 'assistant');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload keeps a user message that merely mentions the marker text', () => {
  // Only whole content exactly equal to the marker is synthetic; a real user
  // prompt that mentions it must survive.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    fs.writeFileSync(file, JSON.stringify({
      type: 'user',
      uuid: 'u1',
      message: { role: 'user', content: 'why did you print [Request interrupted by user]?' },
    }) + '\n');

    const { messages } = buildSessionMessagesPayload(file);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].uuid, 'u1');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload drops rewound branches of the transcript', () => {
  // Rewind never deletes rows: the CLI forks in place, so the next user
  // message parents onto the pre-rewind assistant and the discarded span
  // stays on disk as a dead branch. Reading line-by-line would render it;
  // only the parentUuid chain from the newest leaf is live.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-session-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    fs.writeFileSync(file, [
      JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-01-01T10:00:00Z', message: { role: 'user', content: 'first' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T10:00:05Z', message: { id: 'm1', role: 'assistant', content: 'answer one' } }),
      JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-01-01T10:01:00Z', message: { role: 'user', content: 'rewound question' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-01-01T10:01:05Z', message: { id: 'm2', role: 'assistant', content: 'rewound answer' } }),
      JSON.stringify({ type: 'user', uuid: 'u3', parentUuid: 'a1', timestamp: '2026-01-01T10:02:00Z', message: { role: 'user', content: 'retry question' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a3', parentUuid: 'u3', timestamp: '2026-01-01T10:02:05Z', message: { id: 'm3', role: 'assistant', content: 'retry answer' } }),
    ].join('\n') + '\n');

    const { success, messages } = buildSessionMessagesPayload(file);
    assert.equal(success, true);
    assert.deepEqual(messages.map((m) => m.uuid), ['u1', 'a1', 'u3', 'a3']);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('isUserTextMessage rejects the interruption markers', () => {
  // getLatestUserMessage feeds the rewind uuid-sync: the interruption row must
  // never be picked as the "latest user message", or the user's real last
  // message keeps its uuid unpatched and rewind loses the anchor.
  assert.equal(isUserTextMessage({
    type: 'user',
    uuid: 'u1',
    message: { role: 'user', content: '[Request interrupted by user]' },
  }), false);
  assert.equal(isUserTextMessage({
    type: 'user',
    uuid: 'u2',
    message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
  }), false);
  assert.equal(isUserTextMessage({
    type: 'user',
    uuid: 'u3',
    message: { role: 'user', content: 'hi' },
  }), true);
});

test('isInterruptionMarker matches only the synthetic markers', () => {
  assert.equal(isInterruptionMarker({
    type: 'user',
    message: { role: 'user', content: '[Request interrupted by user]' },
  }), true);
  assert.equal(isInterruptionMarker({
    type: 'user',
    message: { role: 'user', content: '[Request interrupted by user for tool use]' },
  }), true);
  assert.equal(isInterruptionMarker({
    type: 'user',
    message: { role: 'user', content: 'why did you print [Request interrupted by user]?' },
  }), false);
  assert.equal(isInterruptionMarker({ type: 'assistant', message: { role: 'assistant', content: '[Request interrupted by user]' } }), false);
  assert.equal(isInterruptionMarker(null), false);
});

// ===== buildSessionMessagesPagePayload (turn-based pagination) =====

/**
 * Helper: write a JSONL session with `turnCount` user/assistant pairs.
 * Each user message gets a uuid so it counts as a turn start.
 */
function writeTurnFixture(turnCount) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-page-'));
  const file = path.join(tempDir, 'session.jsonl');
  const lines = [];
  for (let i = 0; i < turnCount; i++) {
    lines.push(JSON.stringify({ type: 'user', uuid: `u${i}`, message: { role: 'user', content: `q${i}` } }));
    lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: `a${i}` } }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return { tempDir, file };
}

test('buildSessionMessagesPagePayload returns the latest page when beforeTurn is omitted', () => {
  const { tempDir, file } = writeTurnFixture(10);
  try {
    const page = buildSessionMessagesPagePayload(file, null, 3);
    assert.equal(page.success, true);
    assert.equal(page.totalTurns, 10);
    assert.equal(page.fromTurn, 7);
    assert.equal(page.toTurn, 10);
    assert.equal(page.hasMore, true);
    assert.equal(page.cursorReset, false);
    // 3 turns x 2 messages each
    assert.equal(page.messages.length, 6);
    assert.equal(page.messages[0].message.content, 'q7');
    assert.equal(page.messages[page.messages.length - 1].message.content, 'a9');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload returns an earlier page with beforeTurn', () => {
  const { tempDir, file } = writeTurnFixture(10);
  try {
    const page = buildSessionMessagesPagePayload(file, 7, 3);
    assert.equal(page.success, true);
    assert.equal(page.fromTurn, 4);
    assert.equal(page.toTurn, 7);
    assert.equal(page.hasMore, true);
    assert.equal(page.messages[0].message.content, 'q4');
    assert.equal(page.messages[page.messages.length - 1].message.content, 'a6');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload reports hasMore=false on the first page', () => {
  const { tempDir, file } = writeTurnFixture(10);
  try {
    // Walk to the first page: latest(7..10) -> (4..7) -> (1..4) -> (0..1)
    const page = buildSessionMessagesPagePayload(file, 1, 3);
    assert.equal(page.fromTurn, 0);
    assert.equal(page.toTurn, 1);
    assert.equal(page.hasMore, false);
    assert.equal(page.messages[0].message.content, 'q0');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload sets cursorReset when beforeTurn exceeds history', () => {
  const { tempDir, file } = writeTurnFixture(5);
  try {
    const page = buildSessionMessagesPagePayload(file, 99, 3);
    assert.equal(page.success, true);
    assert.equal(page.cursorReset, true);
    // Falls back to the latest page
    assert.equal(page.toTurn, 5);
    assert.equal(page.fromTurn, 2);
    assert.equal(page.messages[0].message.content, 'q2');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload never splits a turn across pages', () => {
  // A turn = user + assistant + tool rows. The page boundary must align to
  // the user message, never cut between a tool_use and its tool_result.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-page-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    const lines = [];
    for (let i = 0; i < 5; i++) {
      lines.push(JSON.stringify({ type: 'user', uuid: `u${i}`, message: { role: 'user', content: `q${i}` } }));
      // Assistant turn with two content rows (e.g. text + tool_use)
      lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `a${i}-1` }] } }));
      lines.push(JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash' }] } }));
    }
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const page = buildSessionMessagesPagePayload(file, null, 2);
    assert.equal(page.success, true);
    assert.equal(page.totalTurns, 5);
    assert.equal(page.fromTurn, 3);
    assert.equal(page.toTurn, 5);
    // 2 turns x 3 messages each — the whole assistant group stays together
    assert.equal(page.messages.length, 6);
    assert.equal(page.messages[0].message.content, 'q3');
    assert.equal(page.messages[page.messages.length - 1].message.content[0].name, 'Bash');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('bookkeeping rows do not create a phantom prompt before the first question', (t) => {
  const { tempDir, file } = writeTurnFixture(0);
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const rows = [
    { type: 'system', uuid: 'setup' },
    { type: 'user', uuid: 'auto', origin: { kind: 'peer' }, message: { content: 'status' } },
    { type: 'user', uuid: 'receipt', message: { content: [{ type: 'tool_result', tool_use_id: 't' }] } },
  ];
  fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const empty = buildSessionMessagesPagePayload(file);
  assert.equal(empty.totalTurns, 0);
  assert.deepEqual(empty.messages, rows);
  fs.appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'first', message: { content: 'Question' } }));
  const first = buildSessionMessagesPagePayload(file, null, 1);
  assert.equal(first.totalTurns, 1);
  assert.equal(first.hasMore, false);
  assert.equal(first.messages.length, 4);
});

test('a long tool chain pages by round trip while the directory seeks the whole prompt', (t) => {
  const { tempDir, file } = writeTurnFixture(1);
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const rows = [];
  for (let i = 0; i < 30; i++) {
    rows.push({ type: 'assistant', uuid: 'call' + i, message: { content: [{ type: 'tool_use', id: 't' + i }] } },
      { type: 'user', uuid: 'result' + i, message: { content: [{ type: 'tool_result', tool_use_id: 't' + i, content: 'private result' }] } });
  }
  rows.push({ type: 'user', uuid: 'image', message: { content: [{ type: 'image', source: { data: 'private image' } }] } },
    { type: 'user', uuid: 'repeat', message: { content: 'q0' } });
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');

  // One agentic prompt must not pull its whole tool chain into a three-turn page.
  const latest = buildSessionMessagesPagePayload(file, null, 3);
  assert.deepEqual(latest.messages.map(row => row.uuid), ['call29', 'result29', 'image', 'repeat']);
  assert.equal(latest.totalTurns, 32);
  assert.equal(latest.fromTurn, 29);
  assert.deepEqual(latest.directory, [
    { turn: 0, span: 30, id: 'u0', content: 'q0' },
  ]);
  assert.deepEqual(buildSessionMessagesPagePayload(file, null, 1).directory.at(-1),
    { turn: 30, span: 1, id: 'image', content: [{ type: 'image' }] });
  for (let before = 32; before > 0; before -= 2) {
    const page = buildSessionMessagesPagePayload(file, before, 2);
    const ids = type => page.messages.flatMap(row => row.message.content)
      .filter(block => block?.type === type).map(block => block.id ?? block.tool_use_id);
    assert.deepEqual(ids('tool_result'), ids('tool_use'), `page before ${before} splits a tool call`);
  }
  const first = buildSessionMessagesPagePayload(file, 30, 30);
  assert.equal(first.fromTurn, 0);
  assert.equal(first.messages.length, 62);
  assert.equal(first.messages.at(-1).uuid, 'result29');
  assert.equal(first.directory, undefined);
});

test('one streamed reply stays on one page around a fast tool result', (t) => {
  const { tempDir, file } = writeTurnFixture(1);
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const rows = [
    { type: 'assistant', uuid: 'a', message: { id: 'm1', content: [{ type: 'tool_use', id: 'x' }] } },
    { type: 'user', uuid: 'rx', message: { content: [{ type: 'tool_result', tool_use_id: 'x' }] } },
    { type: 'assistant', uuid: 'b', message: { id: 'm1', content: [{ type: 'tool_use', id: 'y' }] } },
    { type: 'user', uuid: 'ry', message: { content: [{ type: 'tool_result', tool_use_id: 'y' }] } },
    { type: 'assistant', uuid: 'c', message: { id: 'm2', content: 'done' } },
  ];
  fs.appendFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const page = buildSessionMessagesPagePayload(file, null, 1);
  assert.equal(page.totalTurns, 2);
  assert.deepEqual(page.messages.map(row => row.uuid), ['c']);
  assert.deepEqual(page.directory, [{ turn: 0, span: 2, id: 'u0', content: 'q0' }]);
});

test('history pagination keeps the compact boundary, summary and slash command together', (t) => {
  const { tempDir, file } = writeTurnFixture(2);
  t.after(() => fs.rmSync(tempDir, { recursive: true, force: true }));
  const entries = [
    { type: 'system', subtype: 'compact_boundary', uuid: 'boundary', compactMetadata: { trigger: 'manual', preTokens: 95 } },
    { type: 'user', uuid: 'summary', isCompactSummary: true, message: { content: 'Compact summary' } },
    { type: 'user', uuid: 'caveat', isMeta: true, message: { content: '<local-command-caveat>Local</local-command-caveat>' } },
    { type: 'user', uuid: 'command', message: { content: [
      { type: 'text', text: 'Injected IDE context' },
      { type: 'text', text: '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>' },
    ] } },
    { type: 'user', uuid: 'stdout', message: { content: '<local-command-stdout>Compacted</local-command-stdout>' } },
    { type: 'user', uuid: 'later', message: { content: 'A new request' } },
  ];
  fs.appendFileSync(file, entries.map(row => JSON.stringify(row)).join('\n') + '\n');

  const latest = buildSessionMessagesPagePayload(file, null, 1);
  assert.deepEqual(latest.messages.map(row => row.uuid), ['later']);
  const compact = buildSessionMessagesPagePayload(file, latest.fromTurn, 1);
  assert.deepEqual(compact.messages.map(row => row.uuid), ['boundary', 'summary', 'caveat', 'command', 'stdout']);
  assert.equal(compact.fromTurn, 2);
});

test('extractSessionTitle follows the CLI resume-picker priority', () => {
  const userPrompt = (uuid, text) => ({
    type: 'user', uuid, message: { role: 'user', content: text },
  });
  // Mirrors cli.js Se(): customTitle > aiTitle > summary > lastPrompt > firstPrompt
  assert.equal(extractSessionTitle([
    { type: 'ai-title', aiTitle: 'AI Title' },
    { type: 'custom-title', customTitle: 'Renamed' },
    { type: 'summary', summary: 'Compacted summary' },
    userPrompt('u1', 'first prompt'),
  ]), 'Renamed');
  assert.equal(extractSessionTitle([
    { type: 'ai-title', aiTitle: 'AI Title' },
    { type: 'summary', summary: 'Compacted summary' },
    userPrompt('u1', 'first prompt'),
  ]), 'AI Title');
  // summary wins over lastPrompt/firstPrompt (Se() checks summary first)
  assert.equal(extractSessionTitle([
    { type: 'summary', summary: 'Compacted summary' },
    { lastPrompt: 'latest prompt' },
    userPrompt('u1', 'first prompt'),
  ]), 'Compacted summary');
  assert.equal(extractSessionTitle([
    { lastPrompt: 'latest prompt' },
    userPrompt('u1', 'first prompt'),
  ]), 'latest prompt');
  assert.equal(extractSessionTitle([
    userPrompt('u1', 'first prompt'),
    userPrompt('u2', 'latest prompt'),
  ]), 'first prompt');
  // Tool-result carriers and interruption markers never become the title
  assert.equal(extractSessionTitle([
    userPrompt('u1', '[Request interrupted by user]'),
    { type: 'user', uuid: 'r1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1' }] } },
  ]), null);
  assert.equal(extractSessionTitle([]), null);
});

test('extractSessionTitle skips isMeta and XML-wrapped rows when deriving firstPrompt', () => {
  const userPrompt = (uuid, text) => ({
    type: 'user', uuid, message: { role: 'user', content: text },
  });
  // Real transcript shapes: caveat rows carry isMeta, command rows don't, but
  // both are CLI plumbing. The webview renders the stored title verbatim.
  assert.equal(extractSessionTitle([
    { type: 'user', uuid: 'm1', isMeta: true, message: { role: 'user', content: '<local-command-caveat>Caveat: ...</local-command-caveat>' } },
    { type: 'user', uuid: 'm2', message: { role: 'user', content: '<command-name>/clear</command-name>\n<command-message>clear</command-message>' } },
    userPrompt('u1', 'real prompt'),
  ]), 'real prompt');
  // A transcript made only of CLI plumbing yields no title at all.
  assert.equal(extractSessionTitle([
    { type: 'user', uuid: 'm2', message: { role: 'user', content: '<command-name>/clear</command-name>' } },
  ]), null);
});

test('extractSessionTitle returns the trimmed title and skips blank records', () => {
  const userPrompt = (uuid, text) => ({
    type: 'user', uuid, message: { role: 'user', content: text },
  });
  assert.equal(extractSessionTitle([
    { type: 'custom-title', customTitle: '  Padded title  ' },
    userPrompt('u1', 'first prompt'),
  ]), 'Padded title');
  assert.equal(extractSessionTitle([
    { type: 'ai-title', aiTitle: '\tTabbed AI title\n' },
  ]), 'Tabbed AI title');
  // Blank records must not become the title nor mask the fallback chain.
  assert.equal(extractSessionTitle([
    { type: 'custom-title', customTitle: '   ' },
    { lastPrompt: ' ' },
    userPrompt('u1', 'first prompt'),
  ]), 'first prompt');
});

test('buildSessionMessagesPagePayload carries the CLI session title', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-page-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', message: { role: 'user', content: 'first prompt' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'a1' } }),
      JSON.stringify({ type: 'user', uuid: 'u2', message: { role: 'user', content: 'second prompt' } }),
      JSON.stringify({ type: 'custom-title', customTitle: 'Renamed in CLI', sessionId: 's' }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');

    const page = buildSessionMessagesPagePayload(file, null, 30);
    assert.equal(page.success, true);
    assert.equal(page.sessionTitle, 'Renamed in CLI');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload reports missing instead of an empty page for a pruned session', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-claude-page-'));
  try {
    // A pruned transcript must surface as missing so Java clears the stale
    // session ID; an "empty page" success would keep resuming a dead session.
    const page = buildSessionMessagesPagePayload(path.join(tempDir, 'nope.jsonl'), null, 30);
    assert.equal(page.success, false);
    assert.equal(page.missing, true);
    assert.equal(page.messages.length, 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload keeps short sessions in one page', () => {
  const { tempDir, file } = writeTurnFixture(5);
  try {
    const page = buildSessionMessagesPagePayload(file, null, 30);
    assert.equal(page.fromTurn, 0);
    assert.equal(page.toTurn, 5);
    assert.equal(page.hasMore, false);
    assert.equal(page.messages.length, 10);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPayload ignores null JSONL entries as before', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-null-history-'));
  try {
    const file = path.join(tempDir, 'session.jsonl');
    fs.writeFileSync(file, 'null\n' + JSON.stringify({ type: 'assistant', message: { content: 'answer' } }) + '\n');
    const result = buildSessionMessagesPayload(file);
    assert.equal(result.success, true);
    assert.equal(result.messages.length, 1);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});


test('forEachJsonlLineSync splits lines across chunk boundaries without corrupting multi-byte text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-jsonl-lines-'));
  try {
    const file = path.join(dir, 'session.jsonl');
    const rows = [
      { text: 'привет, мир — 你好 🙂'.repeat(5) },
      { text: '' },
      { text: 'x'.repeat(100) },
    ];
    // Blank line in the middle and no trailing newline at the end.
    const content = `${JSON.stringify(rows[0])}\n\n${JSON.stringify(rows[1])}\n${JSON.stringify(rows[2])}`;
    fs.writeFileSync(file, content, 'utf8');

    // Odd tiny chunk sizes force multi-byte characters and lines to straddle chunks.
    for (const chunkBytes of [1, 3, 7, 64, 1024 * 1024]) {
      const lines = [];
      forEachJsonlLineSync(file, (line) => lines.push(line), chunkBytes);
      assert.deepEqual(lines, content.split('\n'), `chunkBytes=${chunkBytes}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildSessionMessagesPagePayload and buildSessionMessagesPayload read a transcript line by line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-jsonl-page-'));
  try {
    const file = path.join(dir, 'session.jsonl');
    const lines = [];
    let parentUuid = null;
    for (let i = 0; i < 40; i += 1) {
      const userUuid = `u${i}`;
      const assistantUuid = `a${i}`;
      lines.push(JSON.stringify({ type: 'user', uuid: userUuid, parentUuid, message: { role: 'user', content: `вопрос ${i}` } }));
      lines.push(JSON.stringify({ type: 'assistant', uuid: assistantUuid, parentUuid: userUuid, message: { role: 'assistant', content: [{ type: 'text', text: `ответ ${i}` }] } }));
      parentUuid = assistantUuid;
    }
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const page = buildSessionMessagesPagePayload(file, null, 30);
    assert.equal(page.success, true);
    assert.equal(page.totalTurns, 40);
    assert.equal(page.messages.length, 60);
    assert.equal(page.messages.at(-1).uuid, 'a39');

    const full = buildSessionMessagesPayload(file);
    assert.equal(full.success, true);
    assert.equal(full.messages.length, 80);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager getSession reads a custom profile only when CLAUDE_CONFIG_DIR reaches it', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-profile-home-'));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-profile-dir-'));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-profile-cwd-'));
  try {
    const sessionId = 'profile-session';
    const projectDir = path.join(profile, 'projects', getClaudeProjectKey(fs.realpathSync(cwd)));
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(path.join(projectDir, `${sessionId}.jsonl`), [
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'profile prompt' } }),
      JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'profile answer' }] } }),
    ].join('\n') + '\n');

    const run = (extraEnv) => {
      const env = { ...process.env, HOME: tempHome, USERPROFILE: tempHome };
      delete env.CLAUDE_CONFIG_DIR;
      Object.assign(env, extraEnv);
      const output = execFileSync(
        process.execPath,
        [path.resolve('ai-bridge/channel-manager.js'), 'claude', 'getSession', sessionId, fs.realpathSync(cwd)],
        { cwd: process.cwd(), env, encoding: 'utf8' },
      );
      return JSON.parse(output.trim().split('\n').filter(Boolean).pop());
    };

    const withProfile = run({ CLAUDE_CONFIG_DIR: profile });
    assert.equal(withProfile.success, true);
    assert.equal(JSON.stringify(withProfile.messages).includes('profile prompt'), true);
    assert.equal(JSON.stringify(withProfile.messages).includes('profile answer'), true);

    const withoutProfile = run({});
    assert.equal(JSON.stringify(withoutProfile).includes('profile prompt'), false);
  } finally {
    for (const dir of [tempHome, profile, cwd]) fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// D13 — ledger-backed steer rewrite in both history paths (R2-2)
// ============================================================================

const D13_SESSION = 'd13-session';

function setupD13Ledger(root, uuids) {
  // `root` IS the ledger dir (the same seam steer-ledger.__testing.setBaseDir
  // takes), matching what __setSteerLedgerBaseDir now means.
  const dir = root;
  fs.mkdirSync(dir, { recursive: true });
  const records = uuids.map(steerUuid => ({
    steerUuid,
    steerId: `attempt-${steerUuid}`,
    text: 'x',
    timestamp: 1700000000000,
    sessionId: D13_SESSION,
  }));
  fs.writeFileSync(
    path.join(dir, `${D13_SESSION}.jsonl`),
    records.map(r => JSON.stringify(r)).join('\n') + '\n'
  );
}

/** A transcript whose queued_command prompt attachment carries a source_uuid. */
function writeD13Transcript(file, { sourceUuid, commandMode = 'prompt', origin, withFields = true }) {
  const attachment = {
    type: 'queued_command',
    commandMode,
    prompt: [{ type: 'text', text: 'use the other file' }],
  };
  if (sourceUuid !== undefined) attachment.source_uuid = sourceUuid;
  const row = {
    type: 'attachment',
    sessionId: D13_SESSION,
    attachment,
  };
  if (withFields) {
    row.uuid = 'row-uuid-1';
    row.parentUuid = 'parent-uuid-1';
    row.timestamp = '2026-01-01T10:00:00Z';
  }
  if (origin !== undefined) row.origin = origin;
  // A leading user row establishes the sessionId and a normal turn.
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'user', sessionId: D13_SESSION, uuid: 'u0', message: { role: 'user', content: 'start' } }),
    JSON.stringify(row),
  ].join('\n') + '\n');
}

function withD13Ledger(uuids, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-d13-ledger-'));
  setupD13Ledger(root, uuids);
  __setSteerLedgerBaseDir(root);
  return Promise.resolve()
    .then(body)
    .finally(() => {
      __setSteerLedgerBaseDir(null);
      fs.rmSync(root, { recursive: true, force: true });
    });
}

function tempD13File(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-d13-transcript-'));
  const file = path.join(dir, 'session.jsonl');
  return Promise.resolve()
    .then(() => body(file))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('D13: rewriteSteeredQueuedCommand rewrites only a ledger hit, copying content blocks verbatim', () => {
  const ledger = { has: uuid => uuid === 'steer-uuid' };
  const content = [{ type: 'text', text: 'use the other file' }, { type: 'image', source: { type: 'base64', data: 'AAA' } }];
  const msg = {
    type: 'attachment',
    uuid: 'row-uuid-1',
    parentUuid: 'parent-uuid-1',
    timestamp: '2026-01-01T10:00:00Z',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: content, source_uuid: 'steer-uuid' },
  };
  const result = rewriteSteeredQueuedCommand(msg, ledger);
  assert.equal(result.type, 'user');
  assert.equal(result.steered, true);
  assert.equal(result.message.role, 'user');
  assert.equal(result.message.content, content, 'content blocks copied by reference, not stringified');
  assert.equal(result.uuid, 'row-uuid-1');
  assert.equal(result.parentUuid, 'parent-uuid-1');
  assert.equal(result.timestamp, '2026-01-01T10:00:00Z');
});

test('D13: rewriteSteeredQueuedCommand leaves misses untouched (peer origin, no source_uuid, wrong mode)', () => {
  const ledger = { has: uuid => uuid === 'steer-uuid' };
  const passThrough = [
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'x', source_uuid: 'foreign' }, origin: { kind: 'peer' } },
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'x' } },
    { type: 'attachment', attachment: { type: 'queued_command', commandMode: 'task-notification', prompt: 'x', source_uuid: 'steer-uuid' } },
    { type: 'user', message: { role: 'user', content: 'x' } },
  ];
  for (const msg of passThrough) {
    assert.deepEqual(rewriteSteeredQueuedCommand(msg, ledger), msg, 'non-hits pass through unchanged');
  }
  // A ledger hit is rewritten regardless of origin.kind — the rewrite is by
  // source_uuid only, never by origin (design §3 R2-2).
  const peerHit = {
    type: 'attachment', uuid: 'r',
    attachment: { type: 'queued_command', commandMode: 'prompt', prompt: 'x', source_uuid: 'steer-uuid' },
    origin: { kind: 'peer' },
  };
  assert.equal(rewriteSteeredQueuedCommand(peerHit, ledger).steered, true);
});

test('D13: ledger hit rewrites in BOTH full and paginated history, keeping the three fields and content', () => withD13Ledger(['steer-uuid'], () => tempD13File(file => {
  writeD13Transcript(file, { sourceUuid: 'steer-uuid' });

  const full = buildSessionMessagesPayload(file);
  assert.equal(full.success, true);
  const fullSteer = full.messages.find(m => m.steered === true);
  assert.ok(fullSteer, 'full history must rewrite the ledger hit');
  assert.equal(fullSteer.type, 'user');
  assert.equal(fullSteer.steerId, 'attempt-steer-uuid');
  assert.deepEqual(fullSteer.message.content, [{ type: 'text', text: 'use the other file' }]);
  assert.equal(fullSteer.uuid, 'row-uuid-1');
  assert.equal(fullSteer.parentUuid, 'parent-uuid-1');
  assert.equal(fullSteer.timestamp, '2026-01-01T10:00:00Z');

  const page = buildSessionMessagesPagePayload(file, null, 30);
  const pageSteer = page.messages.find(m => m.steered === true);
  assert.ok(pageSteer, 'paginated history must rewrite the ledger hit');
  assert.equal(pageSteer.type, 'user');
  assert.equal(pageSteer.steerId, 'attempt-steer-uuid');
  assert.deepEqual(pageSteer.message.content, [{ type: 'text', text: 'use the other file' }]);
  assert.equal(pageSteer.uuid, 'row-uuid-1');
  assert.equal(pageSteer.parentUuid, 'parent-uuid-1');
  assert.equal(pageSteer.timestamp, '2026-01-01T10:00:00Z');
})));

test('a deferred steer reloads as its own user turn with the original attempt ID', () => {
  const row = { type: 'user', uuid: 'steer-uuid', message: { role: 'user', content: 'continue' } };
  const ledger = new Map([['steer-uuid', 'attempt-1']]);
  assert.deepEqual(rewriteSteeredQueuedCommand(row, ledger), { ...row, steerId: 'attempt-1', steered: false });
  const ordinary = { ...row, uuid: 'other' };
  assert.equal(rewriteSteeredQueuedCommand(ordinary, ledger), ordinary);
});

test('D13: the writer (appendSteer) and the reader (SteerLedger) agree on the ledger location', async () => {
  // Contract test: steer-service writes records via steer-ledger.appendSteer,
  // history reading resolves them via session-service's SteerLedger. Both must
  // resolve the *same* file from the same override, or a steer silently loses
  // its user row on reload. This test drives the real writer and the real
  // reader against one temp dir instead of hand-writing the JSONL.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-gui-d13-contract-'));
  steerLedgerTesting.setBaseDir(root);
  __setSteerLedgerBaseDir(root);
  try {
    await appendSteer(D13_SESSION, {
      steerUuid: 'steer-uuid',
      steerId: 'attempt-steer-uuid',
      text: 'use the other file',
      timestamp: 1700000000000,
    });

    await tempD13File(async file => {
      writeD13Transcript(file, { sourceUuid: 'steer-uuid' });
      const full = buildSessionMessagesPayload(file);
      const steerRow = full.messages.find(m => m.steered === true);
      assert.ok(steerRow, 'a record written by appendSteer must be readable by the history rewrite');
      assert.deepEqual(steerRow.message.content, [{ type: 'text', text: 'use the other file' }]);

      const page = buildSessionMessagesPagePayload(file, null, 30);
      assert.ok(page.messages.some(m => m.steered === true), 'paginated history resolves the same file');
    });
  } finally {
    steerLedgerTesting.setBaseDir(null);
    __setSteerLedgerBaseDir(null);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('D13: empty ledger leaves full and paginated output equal to the ledger-free baseline', () => withD13Ledger([], () => tempD13File(file => {
  writeD13Transcript(file, { sourceUuid: 'steer-uuid' });
  const before = fs.readFileSync(file, 'utf8');
  // The baseline is the same transcript parsed with no ledger seam at all:
  // with an empty ledger the rewrite must be a no-op, not merely "not steered".
  const baseline = JSON.parse(JSON.stringify(
    buildSessionMessagesPayload(file).messages
  ));

  const full = buildSessionMessagesPayload(file);
  const page = buildSessionMessagesPagePayload(file, null, 30);
  assert.equal(full.messages.some(m => m.steered === true), false);
  assert.equal(page.messages.some(m => m.steered === true), false);
  // Every full-history row must equal its raw transcript row field-for-field:
  // the only permitted transformation is the task-notification reshape, and
  // this transcript has none.
  const rawRows = before.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(full.messages, rawRows, 'no rewrite at all with an empty ledger');
  assert.deepEqual(full.messages, baseline, 'repeat builds are stable');
  const steerRow = full.messages.find(m => m.type === 'attachment');
  assert.ok(steerRow, 'with an empty ledger the attachment passes through unchanged');
  assert.equal(steerRow.attachment.source_uuid, 'steer-uuid');
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'history builders must not mutate the transcript file');
})));
