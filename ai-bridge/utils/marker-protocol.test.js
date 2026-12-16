import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolIds, safePromptArg } from './marker-protocol.js';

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
