import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolIds, emitToolUseMessage, safePromptArg } from './marker-protocol.js';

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
