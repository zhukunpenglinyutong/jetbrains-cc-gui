import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import {
  approvalDescribesCall,
  buildPermissionRequest,
  createUiBridge,
  describeUnidentifiedCall,
  parseApprovalRequest,
} from './ui-bridge.js';

const CWD = resolve('/work/project');
const OTHER = 'Other (type your own)';
const DONE = '✔ Done selecting';

function approvalFrame(id, title, options = ['Approve', 'Approve bash for this session', 'Deny']) {
  return { type: 'extension_ui_request', id, method: 'select', title, options };
}

/**
 * A bridge whose dialogs are answered by the given stubs; `sent` collects the responses.
 *
 * @param {object[]} [options.calls] the running tool calls
 * @param {object[]} [options.late] calls whose start event reaches the bridge only while it waits for one
 */
function harness({ permission = async () => true, answers = async () => null, calls = [], late = [] } = {}) {
  const sent = [];
  const asked = { permission: [], answers: [] };
  const queue = [...calls];
  const starting = [...late];
  const handled = [];
  const awaited = new Map();
  const real = createUiBridge({
    respond: (frame) => {
      sent.push(frame);
      awaited.get(frame.id)?.(frame);
    },
    requestPermission: async (toolName, inputs) => {
      asked.permission.push({ toolName, inputs });
      return permission(toolName, inputs);
    },
    requestAnswers: async (input) => {
      asked.answers.push(input);
      return answers(input);
    },
    claimToolCall: (toolName, describes) => {
      const index = queue.findIndex((call) => call.name === toolName && describes(call.args));
      return index >= 0 ? queue.splice(index, 1)[0] : undefined;
    },
    runningToolCalls: (toolName) => queue.filter((call) => call.name === toolName),
    waitForToolStart: async (toolName) => {
      const index = starting.findIndex((call) => call.name === toolName);
      if (index < 0) return false;
      queue.push(starting.splice(index, 1)[0]);
      return true;
    },
    cwd: CWD,
  });
  const bridge = {
    handle: (frame) => {
      const done = real.handle(frame);
      handled.push(done);
      return done;
    },
  };
  /** Resolves once every request handed over so far has been dealt with. */
  const idle = () => Promise.all(handled);
  /** Send a request the way OMP does; resolves with the bridge's response to it. */
  const request = (frame) => new Promise((resolveResponse) => {
    const id = `req-${awaited.size + 1}`;
    awaited.set(id, resolveResponse);
    bridge.handle({ type: 'extension_ui_request', id, ...frame });
  });
  return { bridge, sent, asked, idle, request };
}

/**
 * OMP's side of a checkbox question, as its `ask` tool runs it over RPC: the
 * options go out as a `select`, the answer toggles one of them, and the select
 * goes out again until the answer is the "Done" row.
 *
 * @param {Set<string>} [question.held] the checked labels; preselected ones are passed in
 * @param {boolean} [question.doneBeforeOther] the rows of omp 18.12: "Done" comes before
 *   "Other", and only once something is selected
 * @returns {Promise<{ checked: string[], typed: string|undefined }|undefined>} undefined when cancelled
 */
async function ompCheckboxQuestion(request, {
  title, labels, held = new Set(), required = false, doneBeforeOther = false,
}) {
  let typed;
  for (;;) {
    const count = held.size + (typed === undefined ? 0 : 1);
    const response = await request({
      method: 'select',
      title: `${count > 0 ? `(${count} selected) ` : ''}${title}`,
      options: doneBeforeOther
        ? [...labels, ...(count > 0 ? [DONE] : []), OTHER]
        : [...labels, OTHER, ...(!required || count > 0 ? [DONE] : [])],
    });
    if (response.cancelled) return undefined;
    if (response.value === DONE) return { checked: labels.filter((label) => held.has(label)), typed };
    if (response.value === OTHER) {
      // Selecting "Other" again drops the text; otherwise OMP asks for it.
      if (typed !== undefined) {
        typed = undefined;
      } else {
        const text = await request({ method: 'input', title });
        if (text.value?.trim()) typed = text.value;
      }
    } else if (labels.includes(response.value) && !held.delete(response.value)) {
      held.add(response.value);
    }
  }
}

/** A question dialog that gives one scripted answer per question; `undefined` dismisses it. */
function answering(...replies) {
  return async (input) => {
    const [question] = input.questions;
    const reply = replies.shift();
    const value = typeof reply === 'function' ? reply(question) : reply;
    return value === undefined ? {} : { [question.id]: value };
  };
}

test('parseApprovalRequest reads the tool and its details, and picks the once-only choices', () => {
  assert.deepEqual(
    parseApprovalRequest(approvalFrame('1', 'Allow tool: bash\nCommand: echo hi > out.txt')),
    { toolName: 'bash', details: 'Command: echo hi > out.txt', approve: 'Approve', deny: 'Deny' },
  );
  // "Ask and remember" mode offers grants; the plugin still answers for this call only.
  const cached = approvalFrame('2', 'Allow tool: read\nPath: src/a.ts', [
    'Approve Directory: src',
    'Always Approve Directory: src',
    'Approve File',
    'Always Approve File',
    'Approve Once',
    'Deny',
  ]);
  assert.equal(parseApprovalRequest(cached).approve, 'Approve Once');
});

test('parseApprovalRequest leaves ordinary selects alone', () => {
  assert.equal(parseApprovalRequest({ method: 'select', title: 'Pick one', options: ['A', 'B'] }), null);
  // A tool question that merely starts like an approval but offers no deny choice.
  assert.equal(parseApprovalRequest(approvalFrame('1', 'Allow tool: bash', ['Approve', 'Later'])), null);
  assert.equal(parseApprovalRequest({ method: 'input', title: 'Allow tool: bash' }), null);
});

test('buildPermissionRequest shows bash and file writes in the shapes the plugin dialog knows', () => {
  assert.deepEqual(
    buildPermissionRequest({ toolName: 'bash', details: 'Command: ls' }, { args: { command: 'ls' } }, { cwd: CWD }),
    { toolName: 'Bash', inputs: { command: 'ls', cwd: CWD } },
  );
  assert.deepEqual(
    buildPermissionRequest(
      { toolName: 'write', details: 'Path: notes.md' },
      { args: { path: 'notes.md', content: 'hello' } },
      { cwd: CWD },
    ),
    { toolName: 'Write', inputs: { file_path: resolve(CWD, 'notes.md'), content: 'hello' } },
  );
});

test('buildPermissionRequest falls back to OMP\'s own description of the call', () => {
  // A device write is not a file write, and an edit patch has no before/after text.
  assert.deepEqual(
    buildPermissionRequest({ toolName: 'write', details: 'Path: xd://lsp' }, { args: { path: 'xd://lsp', content: '{}' } }, { cwd: CWD }),
    { toolName: 'write', inputs: { text: 'Path: xd://lsp' } },
  );
  assert.deepEqual(
    buildPermissionRequest({ toolName: 'edit', details: 'Path: a.ts\n-1|x\n+1|y' }, { args: { input: '[a.ts#1A2B]' } }),
    { toolName: 'edit', inputs: { text: 'Path: a.ts\n-1|x\n+1|y' } },
  );
});

test('describeUnidentifiedCall names every running call, and says so when there is none', () => {
  assert.equal(
    describeUnidentifiedCall({ toolName: 'read', details: '' }, [
      { args: { path: 'a.txt' } },
      { args: { path: 'ssh://host/etc/hostname' } },
    ]),
    'OMP did not say which read call it is asking about. Running now:\n'
      + '1. {"path":"a.txt"}\n'
      + '2. {"path":"ssh://host/etc/hostname"}',
  );
  assert.equal(
    describeUnidentifiedCall({ toolName: 'read', details: 'Reason: Restricted folder: /srv' }, []),
    'Reason: Restricted folder: /srv\n\n'
      + 'OMP did not say which read call it is asking about, and no read call has started yet.',
  );
  // Arguments that would flood the dialog are cut the way OMP cuts its own: 2000 characters, then the rest counted.
  const long = describeUnidentifiedCall({ toolName: 'github', details: '' }, [{ args: { body: 'x'.repeat(3000) } }]);
  assert.match(long, /^1\. \{"body":"x{1991}\[…1011ch elided…\]$/m);
});

test('an approval is answered with the choice matching the permission dialog', async () => {
  const allowed = harness({ permission: async () => true, calls: [{ name: 'bash', args: { command: 'npm test' } }] });
  allowed.bridge.handle(approvalFrame('ui-1', 'Allow tool: bash\nCommand: npm test'));
  await allowed.idle();
  assert.deepEqual(allowed.asked.permission, [{ toolName: 'Bash', inputs: { command: 'npm test', cwd: CWD } }]);
  assert.deepEqual(allowed.sent, [{ type: 'extension_ui_response', id: 'ui-1', value: 'Approve' }]);

  const denied = harness({ permission: async () => false });
  denied.bridge.handle(approvalFrame('ui-2', 'Allow tool: bash\nCommand: rm -rf build'));
  await denied.idle();
  assert.deepEqual(denied.sent, [{ type: 'extension_ui_response', id: 'ui-2', value: 'Deny' }]);
});

test('a permission dialog that fails denies the call', async () => {
  const { bridge, sent, idle } = harness({ permission: async () => { throw new Error('ipc down'); } });
  bridge.handle(approvalFrame('ui-1', 'Allow tool: bash\nCommand: ls'));
  await idle();
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-1', value: 'Deny' }]);
});

test('approvals for the same tool are matched to its calls in order', async () => {
  const { bridge, asked, idle } = harness({
    calls: [{ name: 'bash', args: { command: 'first' } }, { name: 'bash', args: { command: 'second' } }],
  });
  bridge.handle(approvalFrame('a', 'Allow tool: bash\nCommand: first'));
  bridge.handle(approvalFrame('b', 'Allow tool: bash\nCommand: second'));
  await idle();
  assert.deepEqual(asked.permission.map((request) => request.inputs.command), ['first', 'second']);
});

test('prompts that arrive in the opposite order to the calls are matched by content', async () => {
  const { bridge, asked, idle } = harness({
    calls: [{ name: 'bash', args: { command: 'first' } }, { name: 'bash', args: { command: 'second' } }],
  });
  bridge.handle(approvalFrame('a', 'Allow tool: bash\nCommand: second'));
  bridge.handle(approvalFrame('b', 'Allow tool: bash\nCommand: first'));
  await idle();
  assert.deepEqual(asked.permission.map((request) => request.inputs.command), ['second', 'first']);
});

test('a prompt no running call matches shows OMP\'s own text and leaves the calls unclaimed', async () => {
  const running = { name: 'bash', args: { command: 'sleep 6' } };
  const { bridge, asked, idle } = harness({ calls: [running] });
  bridge.handle(approvalFrame('a', 'Allow tool: bash\nCommand: echo danger'));
  await idle();
  assert.deepEqual(asked.permission, [{ toolName: 'bash', inputs: { text: 'Command: echo danger' } }]);

  // The call is still there for its own prompt.
  bridge.handle(approvalFrame('b', 'Allow tool: bash\nCommand: sleep 6'));
  await idle();
  assert.deepEqual(asked.permission[1], { toolName: 'Bash', inputs: { command: 'sleep 6', cwd: CWD } });
});

test('a command OMP printed cut to 2000 characters still claims its call, and the dialog shows all of it', async () => {
  const command = `echo ${'x'.repeat(2495)}`;
  const { bridge, asked, idle } = harness({ calls: [{ name: 'bash', args: { command } }] });
  bridge.handle(approvalFrame('a', `Allow tool: bash\nCommand: ${command.slice(0, 2000)}[…500ch elided…]`));
  await idle();
  assert.deepEqual(asked.permission, [{ toolName: 'Bash', inputs: { command, cwd: CWD } }]);
});

test('a write prompt claims the call even though OMP trimmed the file\'s final newline', async () => {
  const { bridge, asked, idle } = harness({
    calls: [{ name: 'write', args: { path: 'notes.md', content: 'hello\n' } }],
  });
  bridge.handle(approvalFrame('a', 'Allow tool: write\nPath: notes.md\nContent:\nhello'));
  await idle();
  assert.deepEqual(asked.permission, [
    { toolName: 'Write', inputs: { file_path: resolve(CWD, 'notes.md'), content: 'hello\n' } },
  ]);
});

test('a write to a path OMP rewrites is shown with OMP\'s own text', async () => {
  const details = 'Path: @/tmp/other/out.txt\nContent:\nhello';
  const { bridge, asked, idle } = harness({
    calls: [{ name: 'write', args: { path: '@/tmp/other/out.txt', content: 'hello' } }],
  });
  bridge.handle(approvalFrame('a', `Allow tool: write\n${details}`));
  await idle();
  assert.deepEqual(asked.permission, [{ toolName: 'write', inputs: { text: details } }]);
});

test('approvalDescribesCall compares the printed value with the whole one', () => {
  const bash = (details) => ({ toolName: 'bash', details });
  assert.equal(approvalDescribesCall(bash('Command: echo danger'), { command: 'echo danger' }), true);
  assert.equal(approvalDescribesCall(bash('Command: echo'), { command: 'echo danger' }), false);
  assert.equal(approvalDescribesCall(bash('Command: echo danger'), { command: 'echo' }), false);
  assert.equal(approvalDescribesCall(bash('Reason: why\nCommand: a\nb'), { command: 'a\nb' }), true);
  assert.equal(approvalDescribesCall(bash('Command: ls'), {}), false);
  assert.equal(approvalDescribesCall(bash('Command: ls'), undefined), false);

  const write = (details) => ({ toolName: 'write', details });
  const args = { path: 'a.txt', content: 'one' };
  assert.equal(approvalDescribesCall(write('Path: a.txt\nContent:\none'), args), true);
  assert.equal(approvalDescribesCall(write('Path: b.txt\nContent:\none'), args), false);
  assert.equal(approvalDescribesCall(write('Path: a.txt\nContent:\ntwo'), args), false);
  assert.equal(approvalDescribesCall(write('Path: a.txt\nContent:'), { path: 'a.txt', content: '' }), true);

  // No other tool prints its call in a form that can be compared.
  assert.equal(approvalDescribesCall({ toolName: 'browser', details: '' }, { action: 'open' }), false);
  assert.equal(approvalDescribesCall({ toolName: 'read', details: 'Path: a.txt' }, { path: 'a.txt' }), false);
});

test('a prompt that prints nothing about its call lists every running call instead of picking one', async () => {
  const { bridge, asked, idle } = harness({
    calls: [{ name: 'read', args: { path: 'a.txt' } }, { name: 'bash', args: { command: 'ls' } }],
    // The call the prompt is really about: its start event trails the prompt.
    late: [{ name: 'read', args: { path: 'ssh://host/etc/hostname' } }],
  });
  bridge.handle(approvalFrame('a', 'Allow tool: read'));
  await idle();
  assert.deepEqual(asked.permission, [{
    toolName: 'read',
    inputs: {
      text: 'OMP did not say which read call it is asking about. Running now:\n'
        + '1. {"path":"a.txt"}\n'
        + '2. {"path":"ssh://host/etc/hostname"}',
    },
  }]);
});

test('a line OMP adds on its own is not a description of the call', async () => {
  const { bridge, asked, idle } = harness({ calls: [{ name: 'read', args: { path: '/srv/secret' } }] });
  bridge.handle(approvalFrame('a', 'Allow tool: read\nReason: Restricted folder: /srv'));
  await idle();
  assert.deepEqual(asked.permission.map((request) => request.inputs.text), [
    'Reason: Restricted folder: /srv\n\n'
      + 'OMP did not say which read call it is asking about. Running now:\n'
      + '1. {"path":"/srv/secret"}',
  ]);
});

test('a tool that describes its own call is shown with that description, not with a running call\'s arguments', async () => {
  const { bridge, asked, idle } = harness({ calls: [{ name: 'edit', args: { input: '[b.ts#0000]\nCUT 1.=9' } }] });
  bridge.handle(approvalFrame('a', 'Allow tool: edit\nPath: a.ts\n-1|x\n+1|y'));
  await idle();
  assert.deepEqual(asked.permission, [{ toolName: 'edit', inputs: { text: 'Path: a.ts\n-1|x\n+1|y' } }]);
});

test('a bash prompt that arrives before its own call waits for the call to start', async () => {
  const { bridge, asked, idle } = harness({
    calls: [{ name: 'bash', args: { command: 'sleep 6' } }],
    late: [{ name: 'bash', args: { command: 'echo unrelated' } }, { name: 'bash', args: { command: 'rm -rf build' } }],
  });
  bridge.handle(approvalFrame('a', 'Allow tool: bash\nCommand: rm -rf build'));
  await idle();
  assert.deepEqual(asked.permission, [{ toolName: 'Bash', inputs: { command: 'rm -rf build', cwd: CWD } }]);
});

test('a select is asked as one question and answered with the chosen option', async () => {
  const { bridge, sent, asked, idle } = harness({ answers: async () => ({ 'ui-1': 'SQLite' }) });
  bridge.handle({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Which database?',
    options: ['Postgres', 'SQLite'],
    optionDetails: [{ description: 'Needs a server' }, {}],
  });
  await idle();
  assert.deepEqual(asked.answers, [{
    provider: 'omp',
    questions: [{
      id: 'ui-1',
      question: 'Which database?',
      header: '',
      options: [{ label: 'Postgres', description: 'Needs a server' }, { label: 'SQLite', description: '' }],
      multiSelect: false,
      // OMP offers no "Other" row here, so the dialog must not offer a text box either.
      choiceOnly: true,
    }],
  }]);
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-1', value: 'SQLite' }]);
});

test('free text on a choice question goes through OMP\'s "Other" row and its follow-up input', async () => {
  const { bridge, sent, asked, idle } = harness({ answers: async () => ({ 'ui-1': 'DuckDB' }) });
  bridge.handle({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'select',
    title: 'Which database?',
    options: ['Postgres', 'SQLite', 'Other (type your own)'],
  });
  // OMP reacts to "Other" by asking for the text; the user already typed it.
  bridge.handle({ type: 'extension_ui_request', id: 'ui-2', method: 'input', title: 'Which database?' });
  await idle();
  assert.deepEqual(asked.answers[0].questions[0].options.map((option) => option.label), ['Postgres', 'SQLite']);
  assert.equal('choiceOnly' in asked.answers[0].questions[0], false);
  assert.equal(asked.answers.length, 1);
  assert.deepEqual(sent, [
    { type: 'extension_ui_response', id: 'ui-1', value: 'Other (type your own)' },
    { type: 'extension_ui_response', id: 'ui-2', value: 'DuckDB' },
  ]);
});

test('a late Other answer to a withdrawn select cannot answer the next input on the same bridge', async () => {
  const opened = Promise.withResolvers();
  const submitted = Promise.withResolvers();
  const { bridge, asked, sent } = harness({
    answers: ({ questions: [question] }) => {
      if (question.id !== 'choice') return { next: 'Paris' };
      opened.resolve();
      return submitted.promise;
    },
  });
  const first = bridge.handle({
    type: 'extension_ui_request', id: 'choice', method: 'select', title: 'Color?', options: ['Blue', OTHER],
  });
  await opened.promise;
  await bridge.handle({ type: 'extension_ui_request', id: 'cancel', method: 'cancel', targetId: 'choice' });
  submitted.resolve({ choice: ['Green'] });
  await first;
  assert.deepEqual(sent, []);

  await bridge.handle({ type: 'extension_ui_request', id: 'next', method: 'input', title: 'City?' });
  assert.deepEqual(asked.answers.map(({ questions }) => questions[0].id), ['choice', 'next']);
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'next', value: 'Paris' }]);
});

test('an editor consumes Other text once and only on the bridge that received it', async () => {
  const first = harness({ answers: answering('Green', 'Paris') });
  const second = harness({ answers: answering('Rome') });
  await first.request({ method: 'select', title: 'Color?', options: ['Blue', OTHER] });
  const city = { method: 'input', title: 'City?' };
  assert.equal((await second.request(city)).value, 'Rome');
  assert.equal((await first.request({ method: 'editor', title: 'Color?' })).value, 'Green');
  assert.equal((await first.request(city)).value, 'Paris');
  assert.deepEqual(first.asked.answers.map(({ questions }) => questions[0].id), ['req-1', 'req-3']);
  assert.deepEqual(second.asked.answers.map(({ questions }) => questions[0].id), ['req-1']);
});

test('typed text is not carried over to an unrelated later input', async () => {
  const replies = [{ 'ui-1': 'DuckDB' }, { 'ui-2': 'A' }, { 'ui-3': 'my note' }];
  const { bridge, sent, idle } = harness({ answers: async () => replies.shift() });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'DB?', options: ['Postgres', 'Other (type your own)'] });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-2', method: 'select', title: 'Pick', options: ['A', 'B'] });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-3', method: 'input', title: 'Note' });
  await idle();
  assert.deepEqual(sent.map((frame) => frame.value), ['Other (type your own)', 'A', 'my note']);
});

test('a dismissed question, or free text where only options are valid, cancels the request', async () => {
  const dismissed = harness({ answers: async () => null });
  dismissed.bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: ['A', 'B'] });
  await dismissed.idle();
  assert.deepEqual(dismissed.sent, [{ type: 'extension_ui_response', id: 'ui-1', cancelled: true }]);

  const typed = harness({ answers: async () => ({ 'ui-1': 'neither' }) });
  typed.bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: ['A', 'B'] });
  await typed.idle();
  assert.deepEqual(typed.sent, [{ type: 'extension_ui_response', id: 'ui-1', cancelled: true }]);
});

test('confirm takes yes or no only, and a dismissal cancels it', async () => {
  for (const [answer, expected] of [['Yes', { confirmed: true }], ['No', { confirmed: false }], [undefined, { cancelled: true }]]) {
    const { bridge, sent, asked, idle } = harness({ answers: async () => (answer ? { 'ui-1': answer } : {}) });
    bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'confirm', title: 'Confirm', message: 'Continue?' });
    await idle();
    assert.deepEqual(asked.answers[0].questions[0], {
      id: 'ui-1',
      question: 'Confirm\nContinue?',
      header: '',
      options: [{ label: 'Yes', description: '' }, { label: 'No', description: '' }],
      multiSelect: false,
      choiceOnly: true,
    });
    assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-1', ...expected }]);
  }
});

test('input and editor are free-text questions; a secret input stays masked', async () => {
  const { bridge, sent, asked, idle } = harness({ answers: async (input) => ({ [input.questions[0].id]: 'typed' }) });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'input', title: 'API key', secret: true });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-2', method: 'editor', title: 'Notes' });
  await idle();
  assert.deepEqual(asked.answers.map((input) => input.questions[0]), [
    { id: 'ui-1', question: 'API key', header: '', options: [], multiSelect: false, isSecret: true },
    { id: 'ui-2', question: 'Notes', header: '', options: [], multiSelect: false },
  ]);
  assert.deepEqual(sent, [
    { type: 'extension_ui_response', id: 'ui-1', value: 'typed' },
    { type: 'extension_ui_response', id: 'ui-2', value: 'typed' },
  ]);
});

test('dialogs open one at a time, in request order', async () => {
  const release = [];
  const { bridge, asked, idle } = harness({
    answers: (input) => new Promise((resolveAnswer) => {
      release.push(() => resolveAnswer({ [input.questions[0].id]: 'A' }));
    }),
  });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'First', options: ['A'] });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-2', method: 'select', title: 'Second', options: ['A'] });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked.answers.map((input) => input.questions[0].question), ['First']);
  release.shift()();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(asked.answers.map((input) => input.questions[0].question), ['First', 'Second']);
  release.shift()();
  await idle();
});

test('an answer to a request OMP withdrew is not sent', async () => {
  let answer;
  const { bridge, sent, idle } = harness({ answers: () => new Promise((resolveAnswer) => { answer = resolveAnswer; }) });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: ['A'], timeout: 10 });
  await new Promise((r) => setImmediate(r));
  bridge.handle({ type: 'extension_ui_request', id: 'ui-9', method: 'cancel', targetId: 'ui-1' });
  answer({ 'ui-1': 'A' });
  await idle();
  assert.deepEqual(sent, []);
});

test('presentation requests expect no answer', async () => {
  const { bridge, sent, asked, idle } = harness();
  for (const method of ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text', 'open_url']) {
    bridge.handle({ type: 'extension_ui_request', id: `ui-${method}`, method, message: 'x' });
  }
  await idle();
  assert.deepEqual(sent, []);
  assert.deepEqual(asked, { permission: [], answers: [] });
});

test('a request withdrawn while another dialog is open is never asked', async () => {
  let answerFirst;
  const { bridge, sent, asked, idle } = harness({
    answers: (input) => (input.questions[0].id === 'ui-1'
      ? new Promise((resolveAnswer) => { answerFirst = resolveAnswer; })
      : Promise.resolve({ 'ui-2': 'A' })),
  });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'First', options: ['A'] });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-2', method: 'select', title: 'Second', options: ['A'] });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-9', method: 'cancel', targetId: 'ui-2' });
  await new Promise((r) => setImmediate(r));
  answerFirst({ 'ui-1': 'A' });
  await idle();
  assert.deepEqual(asked.answers.map((input) => input.questions[0].question), ['First']);
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-1', value: 'A' }]);
});

test('a checkbox group is asked once, as a multi-select question', async () => {
  const { request, asked } = harness({ answers: answering(['Altura', 'Fuente']) });
  const result = await ompCheckboxQuestion(request, { title: '¿Qué cambiar?', labels: ['Altura', 'Ancho', 'Fuente'] });

  assert.deepEqual(result, { checked: ['Altura', 'Fuente'], typed: undefined });
  // OMP's own "Other" and "Done" rows are not options: the dialog has a text box and a submit button.
  assert.deepEqual(asked.answers.map((input) => input.questions), [[{
    id: 'req-1',
    question: '¿Qué cambiar?',
    header: '',
    options: [
      { label: 'Altura', description: '' },
      { label: 'Ancho', description: '' },
      { label: 'Fuente', description: '' },
    ],
    multiSelect: true,
    required: false,
  }]]);
});

test('options the form preselects open checked, and OMP still holds them while the user decides', async () => {
  const held = new Set(['Ancho', 'Fuente']);
  let heldWhileAsking;
  const { request, asked } = harness({
    answers: answering(() => {
      heldWhileAsking = [...held];
      return ['Altura', 'Fuente'];
    }),
  });
  const result = await ompCheckboxQuestion(request, { title: 'Pick', labels: ['Altura', 'Ancho', 'Fuente'], held });

  assert.deepEqual(asked.answers.map((input) => input.questions[0].options), [[
    { label: 'Altura', description: '' },
    { label: 'Ancho', description: '', selected: true },
    { label: 'Fuente', description: '', selected: true },
  ]]);
  // A timeout on OMP's side submits what it holds, which must be the form's own selection.
  assert.deepEqual(heldWhileAsking, ['Ancho', 'Fuente']);
  assert.deepEqual(result, { checked: ['Altura', 'Fuente'], typed: undefined });
});

test('text typed into a checkbox question is added through OMP\'s "Other" row', async () => {
  const { request, asked } = harness({ answers: answering(['Altura', 'Color']) });
  const result = await ompCheckboxQuestion(request, { title: 'Pick', labels: ['Altura', 'Ancho'] });
  assert.deepEqual(result, { checked: ['Altura'], typed: 'Color' });
  // The text was typed in the dialog; OMP's follow-up `input` request must not ask again.
  assert.equal(asked.answers.length, 1);
});

test('submitting nothing ends an optional group empty; dismissing the dialog cancels it', async () => {
  const submitted = harness({ answers: answering([]) });
  assert.deepEqual(
    await ompCheckboxQuestion(submitted.request, { title: 'Pick', labels: ['A', 'B'], held: new Set(['B']) }),
    { checked: [], typed: undefined },
  );

  const dismissed = harness({ answers: answering(undefined) });
  assert.equal(await ompCheckboxQuestion(dismissed.request, { title: 'Pick', labels: ['A', 'B'] }), undefined);
});

test('a group that needs an answer shows its first pick checked and takes more', async () => {
  // Until something is selected OMP sends such a group like a single choice.
  const { request, asked } = harness({ answers: answering('Ancho', ['Ancho', 'Fuente']) });
  const result = await ompCheckboxQuestion(request, {
    title: 'Pick',
    labels: ['Altura', 'Ancho', 'Fuente'],
    required: true,
  });

  assert.deepEqual(result, { checked: ['Ancho', 'Fuente'], typed: undefined });
  assert.deepEqual(asked.answers.map((input) => input.questions[0].multiSelect), [false, true]);
  assert.deepEqual(asked.answers[1].questions[0].options, [
    { label: 'Altura', description: '' },
    { label: 'Ancho', description: '', selected: true },
    { label: 'Fuente', description: '' },
  ]);
});

test('omp 18.12 rows (Done before "Other", none until a pick) still end in one multi-select', async () => {
  const { request, asked } = harness({ answers: answering('Go', ['Go', 'Zig']) });
  const result = await ompCheckboxQuestion(request, {
    title: 'Which languages?',
    labels: ['Go', 'Rust', 'Zig'],
    doneBeforeOther: true,
  });

  assert.deepEqual(result, { checked: ['Go', 'Zig'], typed: undefined });
  assert.deepEqual(asked.answers.map((input) => input.questions[0].multiSelect), [false, true]);
  assert.deepEqual(asked.answers[1].questions[0].options.map((option) => option.label), ['Go', 'Rust', 'Zig']);
});

test('omp 18.12 rows take typed text and an emptied selection like the newer ones', async () => {
  const typed = harness({ answers: answering('Go', ['Go', 'Odin']) });
  assert.deepEqual(
    await ompCheckboxQuestion(typed.request, { title: 'Pick', labels: ['Go', 'Rust'], doneBeforeOther: true }),
    { checked: ['Go'], typed: 'Odin' },
  );

  // Nothing selected leaves no "Done" row, so the question comes back until it has an answer.
  const emptied = harness({ answers: answering('Go', [], ['Rust']) });
  assert.deepEqual(
    await ompCheckboxQuestion(emptied.request, { title: 'Pick', labels: ['Go', 'Rust'], doneBeforeOther: true }),
    { checked: ['Rust'], typed: undefined },
  );
  assert.deepEqual(emptied.asked.answers.map((input) => input.questions[0].required), [undefined, false, true]);
});

test('an option that reads like the closing row is still an option', async () => {
  const labels = ['Keep going', 'Done selecting'];
  const { request, asked } = harness({ answers: answering(['Done selecting']) });
  const result = await ompCheckboxQuestion(request, { title: 'Pick', labels });

  assert.deepEqual(result, { checked: ['Done selecting'], typed: undefined });
  assert.deepEqual(asked.answers[0].questions[0].options.map((option) => option.label), labels);
});

test('a checkbox group without OMP\'s "Other" row takes no typed answer', async () => {
  const { request, asked } = harness({ answers: answering(['A']) });
  const response = await request({ method: 'select', title: 'Pick', options: ['A', 'B', DONE] });
  assert.equal(response.value, 'A');
  assert.equal(asked.answers[0].questions[0].choiceOnly, true);
});

test('clearing a group that needs an answer asks again and insists on one', async () => {
  const { request, asked } = harness({ answers: answering('A', [], ['B']) });
  const result = await ompCheckboxQuestion(request, { title: 'Pick', labels: ['A', 'B'], required: true });

  assert.deepEqual(result, { checked: ['B'], typed: undefined });
  assert.deepEqual(
    asked.answers.slice(1).map((input) => ({
      required: input.questions[0].required,
      selected: input.questions[0].options.filter((option) => option.selected).map((option) => option.label),
    })),
    [{ required: false, selected: ['A'] }, { required: true, selected: [] }],
  );
});

test('text already typed for a group stays unless new text replaces it', async () => {
  // The first, single-choice round is answered with text, so OMP holds an "Other" answer and no label.
  const kept = harness({ answers: answering('Color', ['A']) });
  assert.deepEqual(
    await ompCheckboxQuestion(kept.request, { title: 'Pick', labels: ['A', 'B'], required: true }),
    { checked: ['A'], typed: 'Color' },
  );
  assert.deepEqual(kept.asked.answers[1].questions[0].options.filter((option) => option.selected), []);

  const replaced = harness({ answers: answering('Color', ['A', 'Borde']) });
  assert.deepEqual(
    await ompCheckboxQuestion(replaced.request, { title: 'Pick', labels: ['A', 'B'], required: true }),
    { checked: ['A'], typed: 'Borde' },
  );
});

test('rounds whose count does not follow the toggles are shown as ordinary selects', async () => {
  const { request, asked } = harness({ answers: answering('B') });
  const round = { method: 'select', title: '(1 selected) Pick', options: ['A', 'B', DONE] };
  // The bridge toggles an option to learn which one is checked; this sender does not count it.
  await request(round);
  const response = await request(round);

  assert.equal(response.value, 'B');
  assert.deepEqual(asked.answers.map((input) => input.questions[0]), [{
    id: 'req-2',
    question: '(1 selected) Pick',
    header: '',
    options: [{ label: 'A', description: '' }, { label: 'B', description: '' }, { label: DONE, description: '' }],
    multiSelect: false,
    choiceOnly: true,
  }]);
});

test('a failed checkbox probe restoration falls back to ordinary selects for the remaining rounds', async () => {
  const { request, asked, sent } = harness({ answers: answering('B', DONE) });
  const round = { method: 'select', title: '(1 selected) Pick', options: ['A', 'B', DONE] };
  await request(round);
  const changed = { ...round, title: '(2 selected) Pick' };
  await request(changed);
  // Toggling A back did not restore the count. Both remaining rounds need their own dialogs.
  await request(changed);
  await request(round);

  assert.deepEqual(sent.map(({ id, value }) => [id, value]), [
    ['req-1', 'A'], ['req-2', 'A'], ['req-3', 'B'], ['req-4', DONE],
  ]);
  assert.deepEqual(asked.answers.map(({ questions: [q] }) => [q.id, q.question, q.multiSelect]), [
    ['req-3', changed.title, false], ['req-4', round.title, false],
  ]);
});

test('withdrawing a queued checkbox round discards pending toggles for an identical question', async () => {
  const { bridge, request, asked, sent } = harness({ answers: answering(['A', 'B'], ['B']) });
  const round = { method: 'select', title: 'Pick', options: ['A', 'B', OTHER, DONE] };
  await request(round);
  const next = bridge.handle({ type: 'extension_ui_request', id: 'queued', ...round, title: '(1 selected) Pick' });
  await bridge.handle({ type: 'extension_ui_request', id: 'cancel', method: 'cancel', targetId: 'queued' });
  await next;

  const result = await ompCheckboxQuestion(request, { title: 'Pick', labels: ['A', 'B'] });
  assert.deepEqual(result, { checked: ['B'], typed: undefined });
  assert.deepEqual(asked.answers.map(({ questions }) => questions[0].id), ['req-1', 'req-2']);
  assert.deepEqual(sent.map(({ id, value }) => [id, value]), [['req-1', 'A'], ['req-2', 'B'], ['req-3', DONE]]);
});

test('an answer that comes after OMP withdrew a checkbox question is not replayed into the next one', async () => {
  let answerFirst;
  const replies = [
    () => new Promise((resolveAnswer) => { answerFirst = resolveAnswer; }),
    (question) => ({ [question.id]: ['B'] }),
  ];
  const { bridge, sent, idle, request } = harness({ answers: (input) => replies.shift()(input.questions[0]) });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'select', title: 'Pick', options: ['A', 'B', DONE] });
  await new Promise((r) => setImmediate(r));
  bridge.handle({ type: 'extension_ui_request', id: 'ui-9', method: 'cancel', targetId: 'ui-1' });
  answerFirst({ 'ui-1': ['A', 'B'] });
  await idle();
  assert.deepEqual(sent, []);

  // The same question again starts from its own dialog, not from the choice made too late.
  assert.deepEqual(
    await ompCheckboxQuestion(request, { title: 'Pick', labels: ['A', 'B'] }),
    { checked: ['B'], typed: undefined },
  );
});

const ASK_FORM = `<form>
  <p>Sessions live in memory and are lost on restart</p>
  <fieldset>
    <legend>Session store</legend>
    <label><input type="radio" name="store" value="sqlite" checked> SQLite: one file</label>
    <label><input type="radio" name="store" value="redis"> Redis: shared</label>
  </fieldset>
  <fieldset>
    <legend>Extras</legend>
    <label><input type="checkbox" name="extras" value="ci" checked> CI</label>
    <label><input type="checkbox" name="extras" value="docs"> Docs</label>
  </fieldset>
  <label>Session lifetime (days) <input type="number" name="ttl_days" value="30" min="1"></label>
  <input type="hidden" name="ticket" value="42">
</form>`;

/**
 * The question dialog as the user submits it: `replies` by question text, and
 * every other question the way it opened (preselected options, prefilled text).
 */
function fillingIn(replies = {}) {
  return async ({ questions }) => Object.fromEntries(questions.map((question) => {
    if (question.question in replies) return [question.id, replies[question.question]];
    const selected = question.options.filter((option) => option.selected).map((option) => option.label);
    return [question.id, question.multiSelect ? selected : selected[0] ?? question.defaultText ?? ''];
  }));
}

test('an ask form is one dialog with a question per field, answered with the values by control name', async () => {
  const { bridge, sent, asked, idle } = harness({
    answers: fillingIn({
      'Session store': 'Redis: shared',
      Extras: ['CI', 'Docs', 'terraform'],
      'Session lifetime (days)': '45',
    }),
  });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'form', html: ASK_FORM });
  await idle();

  assert.deepEqual(asked.answers, [{
    provider: 'omp',
    questions: [
      {
        id: 'ui-1:0',
        question: 'Session store',
        header: '',
        detail: 'Sessions live in memory and are lost on restart',
        options: [
          { label: 'SQLite: one file', description: '', selected: true },
          { label: 'Redis: shared', description: '' },
        ],
        multiSelect: false,
        required: false,
      },
      {
        id: 'ui-1:1',
        question: 'Extras',
        header: '',
        options: [{ label: 'CI', description: '', selected: true }, { label: 'Docs', description: '' }],
        multiSelect: true,
        required: false,
      },
      {
        id: 'ui-1:2',
        question: 'Session lifetime (days)',
        header: '',
        options: [],
        multiSelect: false,
        required: false,
        defaultText: '30',
      },
    ],
  }]);
  // Labels go back as option values, typed text as the group's "Other" answer, a number input as a
  // number. The hidden input is OMP's to add.
  assert.deepEqual(sent, [{
    type: 'extension_ui_response',
    id: 'ui-1',
    data: { store: 'redis', extras: ['ci', 'docs', 'terraform'], ttl_days: 45 },
  }]);
});

test('a form submitted the way it opened answers with the form\'s own values', async () => {
  const { bridge, sent, idle } = harness({ answers: fillingIn() });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'form', html: ASK_FORM });
  await idle();
  assert.deepEqual(sent.map((frame) => frame.data), [{ store: 'sqlite', extras: ['ci'], ttl_days: 30 }]);
});

test('a select, a lone checkbox and a blank text field go back in the shapes OMP accepts', async () => {
  const { bridge, sent, asked, idle } = harness({ answers: fillingIn({ Region: 'Europe' }) });
  bridge.handle({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'form',
    html: `<form>
      <label>Region <select name="region"><option value="eu">Europe<option value="us" selected>United States</select></label>
      <label><input type="checkbox" name="notify" value="yes"> Email me when done</label>
      <label>Notes <textarea name="notes"></textarea></label>
    </form>`,
  });
  await idle();

  assert.deepEqual(asked.answers[0].questions, [
    {
      id: 'ui-1:0',
      question: 'Region',
      header: '',
      options: [{ label: 'Europe', description: '' }, { label: 'United States', description: '', selected: true }],
      multiSelect: false,
      // A select always holds one of its options, and nothing else.
      required: true,
      choiceOnly: true,
    },
    {
      id: 'ui-1:1',
      question: 'Email me when done',
      header: '',
      options: [{ label: 'Email me when done', description: '' }],
      multiSelect: true,
      required: false,
      choiceOnly: true,
    },
    { id: 'ui-1:2', question: 'Notes', header: '', options: [], multiSelect: false, required: false },
  ]);
  // An unchecked checkbox is left out; a text field always has its text.
  assert.deepEqual(sent.map((frame) => frame.data), [{ region: 'eu', notes: '' }]);
});

test('an answer that breaks its field is asked once more with the reason, and only that field', async () => {
  const rounds = [fillingIn({ 'Session lifetime (days)': '0' }), fillingIn({ 'Session lifetime (days)': '7' })];
  const { bridge, sent, asked, idle } = harness({ answers: (input) => rounds.shift()(input) });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'form', html: ASK_FORM });
  await idle();

  assert.deepEqual(asked.answers[1].questions, [{
    id: 'ui-1:2',
    question: 'Session lifetime (days)',
    header: '',
    detail: '**Must be at least 1**',
    options: [],
    multiSelect: false,
    required: false,
    // The answer is there to be corrected.
    defaultText: '0',
  }]);
  assert.deepEqual(sent.map((frame) => frame.data), [{ store: 'sqlite', extras: ['ci'], ttl_days: 7 }]);
});

test('an answer that still breaks its field the second time is sent as it is given', async () => {
  // No number fits these limits, and OMP takes a value that breaks them.
  const html = '<form><label>Replicas <input type="number" name="replicas" min="10" max="5"></label></form>';
  const { bridge, sent, asked, idle } = harness({ answers: fillingIn({ Replicas: '7' }) });
  bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'form', html });
  await idle();

  assert.deepEqual(asked.answers.map((input) => input.questions[0].detail), [undefined, '**Must be at least 10**']);
  assert.deepEqual(sent, [{ type: 'extension_ui_response', id: 'ui-1', data: { replicas: 7 } }]);
});

test('dismissing the form cancels it; dismissing the second look at an answer keeps what was given', async () => {
  const dismissed = harness({ answers: async () => ({}) });
  dismissed.bridge.handle({ type: 'extension_ui_request', id: 'ui-1', method: 'form', html: ASK_FORM });
  await dismissed.idle();
  assert.deepEqual(dismissed.sent, [{ type: 'extension_ui_response', id: 'ui-1', cancelled: true }]);

  const rounds = [
    fillingIn({ 'Session store': 'Redis: shared', 'Session lifetime (days)': 'soon' }),
    async () => null,
  ];
  const kept = harness({ answers: (input) => rounds.shift()(input) });
  kept.bridge.handle({ type: 'extension_ui_request', id: 'ui-2', method: 'form', html: ASK_FORM });
  await kept.idle();
  assert.deepEqual(kept.sent, [{
    type: 'extension_ui_response',
    id: 'ui-2',
    data: { store: 'redis', extras: ['ci'], ttl_days: 'soon' },
  }]);
});

test('the cards of a deck are yes/no questions, answered with true and false; a skipped card is left out', async () => {
  const { bridge, sent, asked, idle } = harness({
    answers: fillingIn({
      'N+1 queries in /orders': 'Fix',
      'Badge count lags after logout': 'Ignore',
      'Flaky upload test': 'Skip',
    }),
  });
  bridge.handle({
    type: 'extension_ui_request',
    id: 'ui-1',
    method: 'form',
    html: `<form>
      <p>Which findings should I fix?</p>
      <booldeck yes="Fix" no="Ignore">
        <card name="n_plus_one"><p>N+1 queries in /orders</p><p>One query per row</p></card>
        <card name="stale_badge"><img src="shots/badge.png" alt="Badge after logout"><p>Badge count lags after logout</p></card>
        <card name="flaky_upload"><p>Flaky upload test</p></card>
        <card name="old_docs" no="Later"><p>Docs describe the old API</p></card>
      </booldeck>
    </form>`,
  });
  await idle();

  const sides = (...labels) => labels.map((label) => ({ label, description: '' }));
  assert.deepEqual(asked.answers[0].questions, [
    {
      id: 'ui-1:0',
      question: 'N+1 queries in /orders',
      header: '',
      // The first card carries the form's own text, then what the card says besides its question.
      detail: 'Which findings should I fix&#63;\n\nOne query per row',
      options: sides('Fix', 'Ignore', 'Skip'),
      multiSelect: false,
      required: false,
      choiceOnly: true,
    },
    {
      id: 'ui-1:1',
      question: 'Badge count lags after logout',
      header: '',
      detail: '&#91;Picture&#58; Badge after logout&#93;',
      options: sides('Fix', 'Ignore', 'Skip'),
      multiSelect: false,
      required: false,
      choiceOnly: true,
    },
    {
      id: 'ui-1:2',
      question: 'Flaky upload test',
      header: '',
      options: sides('Fix', 'Ignore', 'Skip'),
      multiSelect: false,
      required: false,
      choiceOnly: true,
    },
    {
      id: 'ui-1:3',
      question: 'Docs describe the old API',
      header: '',
      options: sides('Fix', 'Later', 'Skip'),
      multiSelect: false,
      required: false,
      choiceOnly: true,
    },
  ]);
  // "Skip" and a card left blank both submit nothing.
  assert.deepEqual(sent, [{
    type: 'extension_ui_response',
    id: 'ui-1',
    data: { n_plus_one: true, stale_badge: false },
  }]);
});
