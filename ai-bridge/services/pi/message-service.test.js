import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPiArgs, buildPiRpcArgs, preparePiPrompt } from './message-service.js';
import { cleanupMaterializedImagePaths } from '../../utils/cli-image-input.js';

test('buildPiArgs resumes the exact session via --session <id>', () => {
  const args = buildPiArgs({ message: 'next turn', sessionId: 'abc-123' });
  assert.deepEqual(args, [
    '--print',
    '--mode',
    'json',
    '--session',
    'abc-123',
    'next turn',
  ]);
});

test('buildPiArgs trims surrounding whitespace from sessionId', () => {
  const args = buildPiArgs({ message: 'hi', sessionId: '  abc-123  ' });
  assert.deepEqual(args, ['--print', '--mode', 'json', '--session', 'abc-123', 'hi']);
});

test('buildPiArgs omits session flag for empty or unsafe sessionId', () => {
  for (const sessionId of ['', '   ', '.', '..', '../other', 'a/b', 'a\\b']) {
    const args = buildPiArgs({ message: 'hi', sessionId });
    assert.deepEqual(args, ['--print', '--mode', 'json', 'hi'], `sessionId=${sessionId}`);
  }
});

test('buildPiArgs keeps prompt as last positional after all flags', () => {
  const args = buildPiArgs({
    message: 'describe this',
    sessionId: 'abc-123',
    model: 'openai/gpt-5',
    reasoningEffort: 'high',
  });
  assert.deepEqual(args, [
    '--print',
    '--mode',
    'json',
    '--model',
    'openai/gpt-5',
    '--session',
    'abc-123',
    '--thinking',
    'high',
    'describe this',
  ]);
});

test('preparePiPrompt accepts the image size limit and rejects oversized or non-image attachments', async () => {
  const maxImage = Buffer.alloc(2 * 1024 * 1024).toString('base64');
  const prepared = await preparePiPrompt('inspect', [{
    fileName: 'limit.png', mediaType: 'image/png', data: maxImage,
  }]);
  try {
    assert.equal(prepared.imagePaths.length, 1);
    assert.match(prepared.promptText, /limit.png/);
  } finally {
    await cleanupMaterializedImagePaths(prepared.imagePaths);
  }

  await assert.rejects(preparePiPrompt('keep draft', [{
    fileName: 'too-large.png', mediaType: 'image/png', data: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64'),
  }]));
  await assert.rejects(preparePiPrompt('keep draft', [{
    fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=',
  }]));
});

test('buildPiArgs drops default model aliases and unknown thinking levels', () => {
  const args = buildPiArgs({
    message: 'hi',
    model: 'auto',
    reasoningEffort: 'ludicrous',
  });
  assert.deepEqual(args, ['--print', '--mode', 'json', 'hi']);
});

test('buildPiRpcArgs starts long-lived RPC mode without a positional prompt', () => {
  const args = buildPiRpcArgs({
    sessionId: 'abc-123',
    model: 'openai/gpt-5',
    reasoningEffort: 'high',
  });
  assert.deepEqual(args, [
    '--mode',
    'rpc',
    '--model',
    'openai/gpt-5',
    '--session',
    'abc-123',
    '--thinking',
    'high',
  ]);
});

test('buildPiRpcArgs omits unsafe session ids and default aliases', () => {
  const args = buildPiRpcArgs({
    sessionId: '../other',
    model: 'auto',
    reasoningEffort: 'ludicrous',
  });
  assert.deepEqual(args, ['--mode', 'rpc']);
});
