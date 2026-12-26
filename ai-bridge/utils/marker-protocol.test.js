import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createToolIds,
  emitSessionId,
  emitToolUseMessage,
  isNonEmptySessionId,
  rejectInvalidResume,
  safePromptArg,
} from './marker-protocol.js';

test('a tool input update only describes that tool, even when its ID is reused', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  emitToolUseMessage({ id: 't', name: 'read', input: {} });
  emitToolUseMessage({ id: 't', name: 'read', input: { path: 'a' } });
  const messages = log.mock.calls.map(({ arguments: [line] }) => JSON.parse(line.slice('[MESSAGE] '.length)));
  assert.deepEqual(messages.map(message => message.partial), [true, true]);
  assert.deepEqual(messages[1].message.content, [
    { type: 'tool_use', id: 't', name: 'read', input: { path: 'a' } },
  ]);
});

test('guards a leading @ from pi/omp file argument parsing', () => {
  assert.equal(safePromptArg('@/abs/Foo.java#L1 pregunta'), ' @/abs/Foo.java#L1 pregunta');
});

test('preserves the existing leading dash guard', () => {
  assert.equal(safePromptArg('-algo'), ' -algo');
});

test('leaves ordinary text unchanged', () => {
  assert.equal(safePromptArg('texto normal'), 'texto normal');
});

test('normalizes nullish prompt values to an empty string', () => {
  assert.equal(safePromptArg(null), '');
  assert.equal(safePromptArg(undefined), '');
});

test('anonymous IDs are stream-local, distinct, and cannot cross-pair parallel calls', () => {
  const ids = createToolIds();
  const first = ids.start('', 'read');
  const second = ids.start('', 'read');
  const third = ids.start('', 'bash');
  assert.notEqual(first, second);
  assert.equal(createToolIds().finish('', 'bash'), undefined);
  assert.equal(ids.finish('', 'read'), undefined);
  assert.equal(ids.finish('', 'bash'), third);
  assert.equal(ids.finish('real-id'), 'real-id');
});

test('isNonEmptySessionId rejects CR and LF characters before trimming', () => {
  for (const invalid of [
    'sess_ok\n[SEND_ERROR] {"error":"forged"}',
    'sess_ok\r[SEND_ERROR] {"error":"forged"}',
    'sess_ok\r\n[SEND_ERROR] {"error":"forged"}',
    'sess_ok\n',
    '\nsess_ok',
    'sess_ok\r',
    '\rsess_ok',
    '',
    '   ',
    '.',
    '..',
    'a..b',
    'a/b',
    'a\\b',
    null,
    undefined,
    42,
  ]) {
    assert.equal(isNonEmptySessionId(invalid), false, `expected reject for ${JSON.stringify(invalid)}`);
  }

  for (const valid of ['sess_ok', ' sess_ok ', '299cd332-7948-4a22-b015-e3dffd1bb939', 'dsh:abc']) {
    assert.equal(isNonEmptySessionId(valid), true, `expected accept for ${JSON.stringify(valid)}`);
  }
});

test('fresh and valid sends proceed, but malformed resumes fail without echoing the ID', (t) => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  for (const id of [null, undefined, '', ' \t ', ' sess_ok ']) {
    assert.equal(rejectInvalidResume(id), null);
  }
  assert.deepEqual(lines, []);
  for (const id of ['\r', '\n', 'private\n', '\rprivate', 'private/path', 42]) {
    lines.length = 0;
    assert.equal(rejectInvalidResume(id).outcome, 'error');
    assert.deepEqual(lines.map(line => line.split(' ')[0]), [
      '[MESSAGE_START]', '[STREAM_START]', '[SEND_ERROR]', '[STREAM_END]', '[MESSAGE_END]',
    ]);
    assert.ok(!lines.join('').includes('private'));
  }
});

test('emitSessionId refuses line breaks and invalid session IDs and trims valid ones', (t) => {
  const log = t.mock.method(console, 'log', () => {});

  for (const invalid of [
    'sess_ok\n[SEND_ERROR] {"error":"forged"}',
    'sess_ok\r[SEND_ERROR] {"error":"forged"}',
    'sess_ok\r\n',
    'sess_ok\n',
    '\rsess_ok',
    '',
    '   ',
    'a/b',
    'a\\b',
    '..',
    null,
    undefined,
    42,
  ]) {
    emitSessionId(invalid);
  }
  assert.equal(log.mock.calls.length, 0);

  emitSessionId('sess_ok');
  emitSessionId('  sess_trimmed  ');
  assert.deepEqual(
    log.mock.calls.map(({ arguments: args }) => args),
    [['[SESSION_ID] sess_ok'], ['[SESSION_ID] sess_trimmed']],
  );
});
