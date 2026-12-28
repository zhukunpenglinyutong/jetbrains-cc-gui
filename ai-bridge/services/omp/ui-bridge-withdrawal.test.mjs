import test from 'node:test';
import assert from 'node:assert/strict';
import { createUiBridge } from './ui-bridge.js';

const OTHER = 'Other (type your own)';
const DONE = '✔ Done selecting';

// Keep request IDs under the test's control so a cancellation can target a specific round.
function choiceSession(...replies) {
  const asked = [];
  const sent = [];
  const bridge = createUiBridge({
    respond: (frame) => sent.push(frame),
    requestAnswers: async ({ questions: [question] }) => {
      asked.push(question);
      const next = replies.shift();
      const value = typeof next === 'function' ? await next() : next;
      return { [question.id]: value };
    },
  });
  const send = (frame) => bridge.handle({ type: 'extension_ui_request', ...frame });
  return { send, asked, sent };
}

for (const method of ['input', 'editor']) {
  test(`withdrawing a queued ${method} discards the preceding Other text`, async () => {
    const { send, asked, sent } = choiceSession('Green', 'Paris');
    await send({ id: 'choice', method: 'select', title: 'Color?', options: ['Blue', OTHER] });
    const follow = send({ id: 'follow', method, title: 'Color?' });
    await send({ id: 'cancel', method: 'cancel', targetId: 'follow' });
    await follow;
    await send({ id: 'next', method: 'input', title: 'City?' });

    assert.deepEqual(asked.map((q) => q.id), ['choice', 'next']);
    assert.deepEqual(sent, [
      { type: 'extension_ui_response', id: 'choice', value: OTHER },
      { type: 'extension_ui_response', id: 'next', value: 'Paris' },
    ]);
  });
}

test('withdrawing the select after its Other reply discards the pending text', async () => {
  const { send, asked, sent } = choiceSession('Green', 'Paris');
  await send({ id: 'choice', method: 'select', title: 'Color?', options: ['Blue', OTHER] });
  await send({ id: 'cancel', method: 'cancel', targetId: 'choice' });
  await send({ id: 'next', method: 'input', title: 'City?' });

  assert.deepEqual(asked.map((q) => q.id), ['choice', 'next']);
  assert.deepEqual(sent, [
    { type: 'extension_ui_response', id: 'choice', value: OTHER },
    { type: 'extension_ui_response', id: 'next', value: 'Paris' },
  ]);
});

test('an unrelated cancellation cannot discard the current Other reply', async () => {
  const { send, asked, sent } = choiceSession('Blue', 'Green');
  const choice = { method: 'select', title: 'Color?', options: ['Blue', OTHER] };
  await send({ id: 'previous', ...choice });
  await send({ id: 'current', ...choice });
  await send({ id: 'cancel-previous', method: 'cancel', targetId: 'previous' });
  const unrelated = send({ id: 'unrelated', method: 'confirm', title: 'Proceed?' });
  await send({ id: 'cancel-unrelated', method: 'cancel', targetId: 'unrelated' });
  await unrelated;
  await send({ id: 'follow', method: 'input', title: 'Color?' });

  assert.deepEqual(asked.map((q) => q.id), ['previous', 'current']);
  assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
    ['previous', 'Blue'], ['current', OTHER], ['follow', 'Green'],
  ]);
});

for (const method of ['select', 'input', 'editor']) {
  test(`withdrawing the checkbox ${method} after Other cancels replay for an identical question`, async () => {
    const { send, asked, sent } = choiceSession(['Green'], ['B']);
    const choice = { method: 'select', title: 'Pick', options: ['A', 'B', OTHER, DONE] };
    await send({ id: 'choice', ...choice });
    if (method === 'select') {
      await send({ id: 'cancel', method: 'cancel', targetId: 'choice' });
    } else {
      const follow = send({ id: 'follow', method, title: 'Pick' });
      await send({ id: 'cancel', method: 'cancel', targetId: 'follow' });
      await follow;
    }
    await send({ id: 'next', ...choice });
    await send({ id: 'finish', ...choice, title: '(1 selected) Pick' });

    assert.deepEqual(asked.map((q) => q.id), ['choice', 'next']);
    assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
      ['choice', OTHER], ['next', 'B'], ['finish', DONE],
    ]);
  });
}

for (const timing of ['before', 'after']) {
  test(`withdrawing a fallback select ${timing} its reply resets checkbox detection`, async () => {
    const opened = Promise.withResolvers();
    const submitted = Promise.withResolvers();
    const { send, asked, sent } = choiceSession(() => {
      opened.resolve();
      return submitted.promise;
    }, ['B']);
    const held = { method: 'select', title: '(1 selected) Pick', options: ['A', 'B', OTHER, DONE] };
    const cancel = { id: 'cancel', method: 'cancel', targetId: 'fallback' };
    await send({ id: 'probe', ...held });
    const fallback = send({ id: 'fallback', ...held });
    await opened.promise;
    if (timing === 'before') await send(cancel);
    submitted.resolve(['A']);
    await fallback;
    if (timing === 'after') await send(cancel);
    await send({ id: 'next', ...held, title: 'Pick' });

    assert.deepEqual(asked.map((q) => [q.id, q.multiSelect]), [
      ['fallback', false], ['next', true],
    ]);
    assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
      ['probe', 'A'], ...(timing === 'after' ? [['fallback', 'A']] : []), ['next', 'B'],
    ]);
  });
}

test('a late empty answer cannot reopen a withdrawn required checkbox dialog', async () => {
  const opened = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const { send, asked, sent } = choiceSession([], () => {
    opened.resolve();
    return submitted.promise;
  }, ['B']);
  const held = { method: 'select', title: '(1 selected) Pick', options: ['A', 'B', OTHER, DONE] };
  const empty = { method: 'select', title: 'Pick', options: ['A', 'B', OTHER] };
  await send({ id: 'probe', ...held });
  await send({ id: 'restore', ...empty });
  await send({ id: 'clear', ...held });
  const required = send({ id: 'required', ...empty });
  await opened.promise;
  await send({ id: 'cancel', method: 'cancel', targetId: 'required' });
  submitted.resolve([]);
  await required;

  assert.deepEqual(asked.map((q) => q.id), ['clear', 'required']);
  assert.equal(asked[1].required, true);
  assert.deepEqual(sent.map(({ id, value }) => [id, value]), [['probe', 'A'], ['restore', 'A'], ['clear', 'A']]);
});

for (const stage of ['probe', 'toggle', 'toggle before Other', 'input', 'editor']) {
  test(`withdrawing the last checkbox reply after ${stage} stops replay into the next question`, async () => {
    const answers = { toggle: ['A', 'B'], 'toggle before Other': ['A', 'Green'], input: ['Green'], editor: ['Green'] };
    const { send, asked, sent } = choiceSession(...(stage === 'probe' ? [] : [answers[stage]]), ['A'], 'Paris');
    const choice = { method: 'select', title: 'Pick', options: ['A', 'B', OTHER, DONE] };
    const follow = stage === 'input' || stage === 'editor';
    await send({ id: 'first', ...choice, title: stage === 'probe' ? '(1 selected) Pick' : 'Pick' });
    if (follow) await send({ id: 'text', method: stage, title: 'Pick' });
    await send({ id: 'cancel', method: 'cancel', targetId: follow ? 'text' : 'first' });
    await send({ id: 'next', ...choice });
    await send({ id: 'city', method: 'input', title: 'City?' });

    assert.deepEqual(asked.map((q) => q.id), [
      ...(stage === 'probe' ? [] : ['first']), 'next', 'city',
    ]);
    assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
      ['first', follow ? OTHER : 'A'], ...(follow ? [['text', 'Green']] : []), ['next', 'A'], ['city', 'Paris'],
    ]);
  });
}

test('withdrawing the previous probe while a checkbox dialog is open preserves its replay', async () => {
  const opened = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const { send, asked, sent } = choiceSession(() => {
    opened.resolve();
    return submitted.promise;
  });
  const select = (id, title) => send({
    id, method: 'select', title, options: ['A', 'B', OTHER, DONE],
  });
  await select('probe', '(1 selected) Pick');
  await select('restore', 'Pick');
  const active = select('active', '(1 selected) Pick');
  await opened.promise;
  await send({ id: 'cancel', method: 'cancel', targetId: 'restore' });
  submitted.resolve(['A', 'B']);
  await active;
  await select('finish', '(2 selected) Pick');

  assert.deepEqual(asked.map((q) => q.id), ['active']);
  assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
    ['probe', 'A'], ['restore', 'A'], ['active', 'B'], ['finish', DONE],
  ]);
});

test('unrelated or older withdrawals preserve the active checkbox replay', async () => {
  const { send, asked, sent } = choiceSession(['A', 'B', 'Green']);
  const choice = { method: 'select', title: 'Pick', options: ['A', 'B', OTHER, DONE] };
  await send({ id: 'first', ...choice });
  await send({ id: 'cancel-unrelated', method: 'cancel', targetId: 'unrelated' });
  await send({ id: 'second', ...choice, title: '(1 selected) Pick' });
  await send({ id: 'cancel-old', method: 'cancel', targetId: 'first' });
  const other = send({ id: 'other', method: 'select', title: 'Language?', options: ['Go', 'Rust'] });
  await send({ id: 'cancel-other', method: 'cancel', targetId: 'other' });
  await other;
  await send({ id: 'third', ...choice, title: '(2 selected) Pick' });
  await send({ id: 'text', method: 'input', title: 'Pick' });
  await send({ id: 'cancel-previous', method: 'cancel', targetId: 'third' });
  await send({ id: 'finish', ...choice, title: '(3 selected) Pick' });

  assert.deepEqual(asked.map((q) => q.id), ['first']);
  assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
    ['first', 'A'], ['second', 'B'], ['third', OTHER], ['text', 'Green'], ['finish', DONE],
  ]);
});
