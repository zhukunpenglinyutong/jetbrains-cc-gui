import test from 'node:test';
import assert from 'node:assert/strict';
import { runDevinTurn } from './message-service.js';
import { buildHistoryMessages, listSessions, mapSessionInfo } from './history-service.js';
import { buildModelCatalog } from './models-service.js';
import {
  effortsForModel,
  fusionLeadModel,
  isFusionModel,
  mapDevinToolCall,
  normalizeDevinUsage,
  resolveDevinEffort,
  resolveDevinMode,
  resolveDevinModel,
} from './devin-utils.js';

const CONFIG_OPTIONS = [
  {
    id: 'mode',
    currentValue: 'accept-edits',
    options: [
      { value: 'accept-edits', name: 'Code' },
      { value: 'smart', name: 'Smart' },
      { value: 'plan', name: 'Plan' },
      { value: 'bypass', name: 'Bypass Permissions' },
    ],
  },
  {
    id: 'model',
    currentValue: 'claude-opus-5-5-medium',
    options: [
      { value: 'swe-2-1-medium', name: 'SWE-2.1' },
      { value: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5' },
    ],
  },
  {
    id: 'thought_level',
    currentValue: 'medium',
    options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
  },
];

const update = (sessionUpdate, fields = {}) => ({ sessionUpdate, ...fields });

function confirmChanges(initial = CONFIG_OPTIONS) {
  let configOptions = initial;
  return ({ configId, value }) => {
    configOptions = configOptions.map(o => o.id === configId ? { ...o, currentValue: value } : o);
    return { configOptions };
  };
}

/**
 * Fake `devin acp`: answers requests from `responses` (method → result or
 * function), and lets `session/prompt` play scripted notifications / requests.
 */
function fakeDevin({ responses = {}, promptScript = async () => ({ stopReason: 'end_turn' }) } = {}) {
  const received = [];
  let handlers;
  const client = {
    started: false,
    closed: false,
    killed: false,
    start() { this.started = true; },
    notify(method, params) {
      received.push({ kind: 'notify', method, params });
    },
    async request(method, params) {
      received.push({ kind: 'request', method, params });
      if (method === 'session/prompt') {
        const send = (u) => handlers.onNotification('session/update', { sessionId: params.sessionId, update: u });
        const ask = (m, p) => handlers.onRequest(m, p);
        return promptScript({ send, ask, params });
      }
      const response = responses[method];
      if (response instanceof Error) throw response;
      if (typeof response === 'function') return response(params);
      return response ?? {};
    },
    async close() { this.closed = true; return { code: 0, signal: null }; },
    kill() { this.killed = true; },
  };
  return {
    client,
    received,
    createClient: (h) => {
      handlers = h;
      return client;
    },
  };
}

async function runTurn(fake, options = {}) {
  const events = [];
  const record = (kind) => (value) => events.push([kind, value]);
  const result = await runDevinTurn({
    createClient: fake.createClient,
    message: 'hello',
    cwd: '/work/project',
    emit: {
      sessionId: record('sessionId'),
      contentDelta: record('content'),
      thinkingDelta: record('thinking'),
      toolUse: record('toolUse'),
      toolResult: record('toolResult'),
      usage: record('usage'),
      notice: record('notice'),
      finished: () => events.push(['finished']),
    },
    requestPermission: async () => true,
    ...options,
  });
  return { result, events };
}

async function fileToolFrames(updates) {
  const fake = fakeDevin({
    responses: { 'session/new': { sessionId: 'edits', configOptions: CONFIG_OPTIONS } },
    promptScript: async ({ send }) => {
      for (const frame of updates) send(frame);
      return { stopReason: 'end_turn' };
    },
  });
  const { events } = await runTurn(fake);
  const live = events.flatMap(([kind, value]) => {
    if (kind === 'toolUse') return [{ type: 'tool_use', ...value }];
    if (kind === 'toolResult') return [{
      type: 'tool_result', tool_use_id: value.toolUseId, is_error: !!value.isError, content: value.content,
    }];
    return [];
  });
  const messages = buildHistoryMessages(updates, 'edits');
  assert.equal(new Set(messages.map(m => m.uuid)).size, messages.length);
  assert.deepEqual(messages.flatMap(m => m.message.content), live);
  return live;
}

test('Devin string patches retain all files and one result in live chat and replay', async () => {
  const patch = [
    '*** Begin Patch', '*** Update File: /p/a.ts', '@@', '-old', '+new',
    '*** Add File: /p/b.ts', '+created', '*** Delete File: /p/old.ts', '*** End Patch',
  ].join('\n');
  const toolCallId = 'patch-1';
  const frames = await fileToolFrames([
    update('tool_call', { toolCallId, kind: 'edit', title: 'Edit 3 files', rawInput: patch,
      _meta: { 'cognition.ai/inferenceToolName': 'apply_patch' } }),
    update('tool_call_update', { toolCallId, status: 'completed', content: [
      { type: 'diff', path: '/p/a.ts', oldText: 'old', newText: 'new' },
      { type: 'diff', path: '/p/b.ts', newText: 'created\n' },
    ] }),
  ]);
  assert.equal(frames.length, 2);
  assert.deepEqual(frames[0], { type: 'tool_use', id: toolCallId, name: 'apply_patch', input: { patch } });
  assert.equal(frames[1].tool_use_id, toolCallId);
  assert.equal(frames[1].is_error, false);
});

test('Devin exec keeps its command and reports each confirmed ACP file diff once', async () => {
  const toolCallId = 'exec-1';
  const frames = await fileToolFrames([
    update('tool_call', { toolCallId, kind: 'execute', rawInput: { command: 'format' },
      _meta: { 'cognition.ai/inferenceToolName': 'exec' } }),
    update('tool_call_update', { toolCallId, status: 'in_progress', content: [
      { type: 'diff', path: '/p/changed.ts', oldText: 'before', newText: 'after' },
      { type: 'diff', path: '/p/created.ts', newText: 'body\n' },
      { type: 'diff', path: '/p/gone.ts', oldText: 'gone\n', newText: '', _meta: { 'cognition.ai/fileDeleted': true } },
      { type: 'diff', path: '/p/unchanged.ts', oldText: 'same', newText: 'same' },
      { type: 'diff', path: '/p/missing.ts', oldText: 'incomplete' },
    ] }),
    update('tool_call_update', { toolCallId, status: 'completed', content: [
      { type: 'content', content: { type: 'text', text: 'formatted' } },
    ] }),
    update('tool_call_update', { toolCallId, status: 'completed' }),
  ]);
  assert.equal(frames[0].name, 'Bash');
  assert.equal(frames[1].content, 'formatted');
  assert.equal(frames.length, 8);
  const ids = new Set();
  for (let i = 0; i < frames.length; i += 2) {
    ids.add(frames[i].id);
    assert.equal(frames[i + 1].tool_use_id, frames[i].id);
    assert.equal(frames[i + 1].is_error, false);
  }
  assert.equal(ids.size, 4);
  assert.deepEqual(frames[2].input, { file_path: '/p/changed.ts', old_string: 'before', new_string: 'after' });
  assert.deepEqual(frames[4].input.changes, [{ path: '/p/created.ts', kind: 'add', diff: 'body\n' }]);
  assert.deepEqual(frames[6].input.changes, [{ path: '/p/gone.ts', kind: 'delete', diff: 'gone\n' }]);
});

test('failed or unfinished commands and command text alone never imply file edits', async () => {
  const content = [{ type: 'diff', path: '/p/a', newText: 'pending' }];
  const frames = await fileToolFrames([
    update('tool_call', { kind: 'execute', toolCallId: 'failed', status: 'failed', content }),
    update('tool_call', { kind: 'execute', toolCallId: 'plain', status: 'completed', rawInput: { command: 'echo hi > a' } }),
    update('tool_call', { kind: 'execute', toolCallId: 'pending', status: 'in_progress', content }),
  ]);
  assert.deepEqual(frames.filter(b => b.type === 'tool_use').map(b => b.name), ['Bash', 'Bash', 'Bash']);
  assert.equal(frames[1].is_error, true);
});

test('a late patch payload and an edit to an existing empty file are not lost', async () => {
  const patch = '*** Begin Patch\n*** Add File: /p/added.ts\n+ok\n*** End Patch';
  const frames = await fileToolFrames([
    update('tool_call', { toolCallId: 'late', kind: 'edit', toolName: 'apply_patch' }),
    update('tool_call_update', { toolCallId: 'late', status: 'completed', rawInput: { patch } }),
    update('tool_call', { toolCallId: 'exec', kind: 'execute', status: 'completed',
      content: [{ type: 'diff', path: '/p/empty.ts', oldText: '', newText: 'text' }] }),
  ]);
  assert.deepEqual(frames[0].input, { patch });
  assert.equal(frames[4].name, 'Write');
  assert.equal(frames[4].input.overwrite, true);
});

test('resolvers map plugin selections onto Devin values', () => {
  assert.equal(resolveDevinModel('auto'), null);
  assert.equal(resolveDevinModel(' swe-2-1-medium '), 'swe-2-1-medium');
  assert.equal(resolveDevinModel('fusion-claude-opus-5-5-medium-sidekick-swe-2-high'), 'claude-opus-5-5-medium');
  assert.equal(resolveDevinMode('default'), 'accept-edits');
  assert.equal(resolveDevinMode('plan'), 'plan');
  assert.equal(resolveDevinMode('auto'), 'smart');
  assert.equal(resolveDevinMode('bypassPermissions'), 'bypass');
  assert.equal(resolveDevinMode('bogus'), 'accept-edits');
  assert.equal(resolveDevinEffort('XHIGH'), 'xhigh');
  assert.equal(resolveDevinEffort('ultra'), null);
});

test('a new session streams text, thinking, tools, todos and usage', async () => {
  const fake = fakeDevin({
    responses: {
      initialize: { agentCapabilities: { loadSession: true } },
      'session/new': { sessionId: 'brave-otter', configOptions: CONFIG_OPTIONS },
      'session/set_config_option': confirmChanges(),
    },
    promptScript: async ({ send }) => {
      send(update('agent_thought_chunk', { content: { type: 'text', text: 'Thinking.' } }));
      send(update('tool_call', {
        toolCallId: 'exec:1',
        title: 'Ran ls',
        kind: 'execute',
        rawInput: { command: 'ls', workdir: '/work/project' },
        _meta: { 'cognition.ai/inferenceToolName': 'exec' },
      }));
      send(update('tool_call_update', { toolCallId: 'exec:1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'a.txt' } }] }));
      send(update('tool_call_update', { toolCallId: 'exec:1', status: 'completed' }));
      send(update('tool_call', {
        toolCallId: 'write:1',
        title: 'Wrote ./b.txt',
        kind: 'edit',
        rawInput: { file_path: '/work/project/b.txt' },
        _meta: { 'cognition.ai/inferenceToolName': 'write' },
      }));
      send(update('tool_call_update', {
        toolCallId: 'write:1',
        status: 'completed',
        content: [{ type: 'diff', path: '/work/project/b.txt', newText: 'hi' }],
      }));
      send(update('plan', { entries: [{ content: 'Step one', status: 'in_progress', priority: 'medium' }] }));
      send(update('usage_update', { used: 1200, size: 262144, _meta: { 'cognition.ai/inputTokens': 1100, 'cognition.ai/outputTokens': 100, 'cognition.ai/cachedReadTokens': 1000 } }));
      send(update('usage_update', { used: 1200, size: 262144, _meta: { 'cognition.ai/inputTokens': 1100, 'cognition.ai/outputTokens': 100, 'cognition.ai/subagent_context': { parentAgentId: 'root' } } }));
      send(update('agent_message_chunk', { content: { type: 'text', text: 'Done' } }));
      return { stopReason: 'end_turn' };
    },
  });

  const { result, events } = await runTurn(fake, { model: 'swe-2-1-medium', reasoningEffort: 'high', permissionMode: 'plan' });

  assert.deepEqual(result, { status: 'completed', stopReason: 'end_turn', sessionId: 'brave-otter' });
  const configCalls = fake.received.filter((r) => r.method === 'session/set_config_option').map((r) => [r.params.configId, r.params.value]);
  assert.deepEqual(configCalls, [['model', 'swe-2-1-medium'], ['thought_level', 'high'], ['mode', 'plan']]);
  const kinds = events.map(([kind]) => kind);
  assert.deepEqual(kinds, ['sessionId', 'thinking', 'toolUse', 'toolResult', 'toolUse', 'toolResult', 'toolUse', 'toolResult', 'usage', 'content', 'finished']);
  assert.deepEqual(events[2][1], { id: 'exec:1', name: 'Bash', input: { command: 'ls', description: 'Ran ls', cwd: '/work/project' } });
  assert.deepEqual(events[3][1], { toolUseId: 'exec:1', content: 'a.txt', isError: false });
  // The write card waits for its diff, then shows the written content.
  assert.deepEqual(events[4][1], { id: 'write:1', name: 'Write', input: { file_path: '/work/project/b.txt', content: 'hi' } });
  assert.equal(events[6][1].name, 'TodoWrite');
  assert.deepEqual(events[6][1].input.todos, [{ content: 'Step one', activeForm: 'Step one', status: 'in_progress' }]);
  assert.deepEqual(events[8][1], {
    input_tokens: 100,
    output_tokens: 100,
    cache_read_input_tokens: 1000,
    cache_creation_input_tokens: 0,
    model_context_window: 262144,
  });
  assert.ok(fake.client.closed);
});

test('a resumed session ignores the replayed history and keeps current config', async () => {
  let loadReplay;
  const fake = fakeDevin({
    responses: {
      initialize: { agentCapabilities: { loadSession: true } },
      'session/load': async () => {
        loadReplay?.();
        return { configOptions: CONFIG_OPTIONS };
      },
    },
    promptScript: async ({ send }) => {
      send(update('agent_message_chunk', { content: { type: 'text', text: 'again' } }));
      return { stopReason: 'end_turn' };
    },
  });
  const original = fake.createClient;
  fake.createClient = (handlers) => {
    loadReplay = () => handlers.onNotification('session/update', {
      sessionId: 'old-one',
      update: update('agent_message_chunk', { content: { type: 'text', text: 'replayed' } }),
    });
    return original(handlers);
  };

  const { events } = await runTurn(fake, { sessionId: 'old-one', model: 'auto', reasoningEffort: 'medium', permissionMode: 'default' });

  assert.deepEqual(events, [['sessionId', 'old-one'], ['content', 'again'], ['finished']]);
  assert.equal(fake.received.some((r) => r.method === 'session/new'), false);
  assert.equal(fake.received.some((r) => r.method === 'session/set_config_option'), false);
});

test('a missing session or unavailable resume never sends the follow-up in a new chat', async () => {
  for (const loadSession of [true, false]) {
    const fake = fakeDevin({
      responses: {
        initialize: { agentCapabilities: { loadSession } },
        'session/load': new Error('Session not found'),
      },
    });
    await assert.rejects(runTurn(fake, { sessionId: 'missing' }), /resume/);
    assert.equal(fake.received.some(r => ['session/new', 'session/prompt'].includes(r.method)), false);
    assert.ok(fake.client.closed);
  }
});

test('a resumed session cannot keep bypass permissions when switching to Plan fails', async () => {
  const configOptions = CONFIG_OPTIONS.map(o => o.id === 'mode' ? { ...o, currentValue: 'bypass' } : o);
  for (const reply of [new Error('Mode change rejected'), { configOptions }, {}, () => null, { configOptions: [] }]) {
    const fake = fakeDevin({ responses: {
      'session/load': { configOptions },
      'session/set_config_option': reply,
    } });
    await assert.rejects(runTurn(fake, { sessionId: 'existing', permissionMode: 'plan' }), /mode/i);
    assert.equal(fake.received.some(r => r.method === 'session/prompt'), false);
  }
});

test('setup errors do not publish provisional IDs, fork retries or lose real resume IDs', async () => {
  for (const sessionId of ['', 'existing']) {
    for (const reply of [{}, () => null, { configOptions: CONFIG_OPTIONS }, { configOptions: [] }]) {
      const ids = [];
      const fake = fakeDevin({ responses: {
        'session/new': { sessionId: 'provisional', configOptions: CONFIG_OPTIONS },
        'session/load': { configOptions: CONFIG_OPTIONS },
        'session/set_config_option': reply,
      } });
      await assert.rejects(runTurn(fake, {
        sessionId, model: 'swe-2-1-medium', emit: { sessionId: id => ids.push(id) },
      }), /model/);
      assert.deepEqual(ids, sessionId ? [sessionId] : []);
      assert.equal(fake.received.some(r => r.method === 'session/prompt'), false);
      assert.equal(fake.received.some(r => r.method === 'session/new'), !sessionId);
    }
  }
});

test('an unavailable model leaves retry free to start a fresh session', async () => {
  const ids = [];
  const fake = fakeDevin({ responses: {
    'session/new': { sessionId: 'new', configOptions: CONFIG_OPTIONS },
  } });
  await assert.rejects(runTurn(fake, {
    model: 'missing', emit: { sessionId: id => ids.push(id) },
  }), /model/);
  assert.deepEqual(ids, []);
  assert.equal(fake.received.some(r => r.method === 'session/prompt'), false);
});

test('a later config reply may reflect a supported effort variant but not another model', async () => {
  for (const uid of ['swe-2-1-high', 'swe-2-1-xhigh', 'claude-opus-5-5-high', null]) {
    const change = confirmChanges();
    const fake = fakeDevin({ responses: {
      'session/load': { configOptions: CONFIG_OPTIONS },
      'session/set_config_option': params => {
        const result = change(params);
        if (params.configId !== 'mode') return result;
        return change({ configId: 'model', value: uid });
      },
    } });
    const turn = runTurn(fake, { sessionId: 'old', model: 'swe-2-1-medium', reasoningEffort: 'high', permissionMode: 'auto' });
    const valid = uid === 'swe-2-1-high';
    if (valid) assert.equal((await turn).result.status, 'completed');
    else await assert.rejects(turn, /model/);
    assert.equal(fake.received.some(r => r.method === 'session/prompt'), valid);
  }
});

test('a session open in another Devin client fails the turn instead of forking it', async () => {
  const fake = fakeDevin({
    responses: {
      initialize: { agentCapabilities: { loadSession: true } },
      'session/load': new Error("Session 'x' is already open in another process (PID 1)."),
      'session/new': { sessionId: 'fresh-one', configOptions: CONFIG_OPTIONS },
    },
  });
  const events = [];
  await assert.rejects(runDevinTurn({
    createClient: fake.createClient,
    message: 'hello',
    sessionId: 'x',
    cwd: '/work/project',
    emit: { sessionId: () => {}, notice: () => {}, finished: () => events.push('finished') },
    requestPermission: async () => true,
  }), /open in another Devin window/);
  assert.deepEqual(events, [], 'a failed turn ends through the error path, not as finished');
  assert.equal(fake.received.some((r) => r.method === 'session/new'), false);
  assert.ok(fake.client.closed);
});

test('permission requests go through the plugin dialog and pick the matching option', async () => {
  const asked = [];
  const answers = [];
  const options = [
    { optionId: 'allow_once', kind: 'allow_once' },
    { optionId: 'allow_always', kind: 'allow_always' },
    { optionId: 'reject_once', kind: 'reject_once' },
  ];
  const fake = fakeDevin({
    responses: {
      initialize: {},
      'session/new': { sessionId: 's1', configOptions: CONFIG_OPTIONS },
    },
    promptScript: async ({ send, ask }) => {
      send(update('tool_call', { toolCallId: 'exec:9', title: 'Ran curl', kind: 'execute', rawInput: { command: 'curl x' }, _meta: { 'cognition.ai/inferenceToolName': 'exec' } }));
      answers.push(await ask('session/request_permission', { sessionId: 's1', toolCall: { toolCallId: 'exec:9' }, options }));
      answers.push(await ask('session/request_permission', { sessionId: 's1', toolCall: { toolCallId: 'exec:9' }, options }));
      answers.push(await ask('session/request_permission', {
        sessionId: 's1', toolCall: { toolCallId: 'exec:9' }, options: [options[1]],
      }));
      await assert.rejects(ask('fs/read_text_file', { path: '/x' }), (error) => error.code === -32601);
      return { stopReason: 'end_turn' };
    },
  });
  let allow = true;
  await runTurn(fake, {
    requestPermission: async (name, input, { cwd }) => {
      asked.push([name, input, cwd]);
      const result = allow;
      allow = !allow;
      return result;
    },
  });
  assert.deepEqual(asked[0], ['Bash', { command: 'curl x', description: 'Ran curl' }, '/work/project']);
  assert.deepEqual(answers, [
    { outcome: { outcome: 'selected', optionId: 'allow_once' } },
    { outcome: { outcome: 'selected', optionId: 'reject_once' } },
    { outcome: { outcome: 'cancelled' } },
  ]);
});

async function verifyPlanApproval(targetMode, expected) {
  let answer;
  const fake = fakeDevin({
    responses: {
      initialize: {},
      'session/new': { sessionId: 'p1', configOptions: CONFIG_OPTIONS },
      'session/set_config_option': confirmChanges(),
    },
    promptScript: async ({ send, ask }) => {
      send(update('tool_call', { toolCallId: 'x1', title: 'Exit plan mode', rawInput: { plan: 'Do one thing' }, _meta: { 'cognition.ai/inferenceToolName': 'exit_plan_mode' } }));
      answer = await ask('session/request_permission', {
        sessionId: 'p1',
        toolCall: { toolCallId: 'x1' },
        options: [{ optionId: 'approve', kind: 'allow_once' }, { optionId: 'keep', kind: 'reject_once' }],
      });
      return { stopReason: 'end_turn' };
    },
  });
  const plans = [];
  await runTurn(fake, {
    permissionMode: 'plan',
    requestPermission: async () => { throw new Error('generic dialog must not open'); },
    requestPlanApproval: async (input, options) => {
      plans.push({ ...input, ...options });
      return { approved: targetMode !== 'reject', targetMode };
    },
  });
  assert.deepEqual(plans, [{ plan: 'Do one thing', devinModes: ['default', 'auto', 'bypassPermissions'] }]);
  assert.deepEqual(answer, { outcome: { outcome: 'selected', optionId: expected ? 'approve' : 'keep' } });
  const modeCalls = fake.received.filter((r) => r.method === 'session/set_config_option' && r.params.configId === 'mode').map((r) => r.params.value);
  assert.deepEqual(modeCalls, expected ? ['plan', expected] : ['plan']);
}

for (const [targetMode, expected] of [
  ['default', 'accept-edits'], ['auto', 'smart'], ['bypassPermissions', 'bypass'],
  ['acceptEdits', null], ['reject', null],
]) {
  test(`exit_plan_mode: ${targetMode} only grants a supported posture`, () => verifyPlanApproval(targetMode, expected));
}

test('stopping a turn cancels the prompt and any open dialog', async () => {
  const controller = new AbortController();
  let dialogSignal;
  let dialog;
  const fake = fakeDevin({
    responses: {
      initialize: {},
      'session/new': { sessionId: 's2', configOptions: CONFIG_OPTIONS },
    },
    promptScript: async ({ ask }) => {
      dialog = ask('session/request_permission', {
        sessionId: 's2',
        toolCall: { toolCallId: 'exec:1', rawInput: { command: 'rm -rf build' }, _meta: { 'cognition.ai/inferenceToolName': 'exec' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      });
      setTimeout(() => controller.abort(), 10);
      assert.deepEqual(await dialog, { outcome: { outcome: 'cancelled' } });
      return { stopReason: 'cancelled' };
    },
  });
  const { result } = await runTurn(fake, {
    abortSignal: controller.signal,
    requestPermission: (_name, _input, { signal }) => {
      dialogSignal = signal;
      return new Promise(() => {});
    },
  });
  assert.equal(dialogSignal.aborted, true);
  assert.equal(result.status, 'cancelled');
  assert.ok(fake.received.some((r) => r.kind === 'notify' && r.method === 'session/cancel' && r.params.sessionId === 's2'));
});

test('tool calls map onto the Claude tool names the webview renders', () => {
  const meta = (name) => ({ 'cognition.ai/inferenceToolName': name });
  assert.deepEqual(mapDevinToolCall({ rawInput: { file_path: '/a', offset: 2 }, _meta: meta('read') }), { name: 'Read', input: { file_path: '/a', offset: 2 } });
  assert.deepEqual(mapDevinToolCall({ rawInput: { file_path: '/a', old_string: 'x', new_string: 'y' }, _meta: meta('edit') }), {
    name: 'Edit', input: { file_path: '/a', old_string: 'x', new_string: 'y' },
  });
  assert.deepEqual(mapDevinToolCall({
    rawInput: { file_path: '/a' },
    content: [{ type: 'diff', path: '/a', oldText: 'x\n', newText: 'y\n' }],
    _meta: meta('edit'),
  }), { name: 'Edit', input: { file_path: '/a', old_string: 'x\n', new_string: 'y\n' } });
  assert.deepEqual(mapDevinToolCall({ rawInput: { pattern: 'foo', path: 'src', glob_pattern: '*.ts', case_insensitive: true }, _meta: meta('grep') }), {
    name: 'Grep', input: { pattern: 'foo', path: 'src', glob: '*.ts', '-i': true },
  });
  assert.deepEqual(mapDevinToolCall({ rawInput: { pattern: '**/*.md' }, _meta: meta('find_file_by_name') }), { name: 'Glob', input: { pattern: '**/*.md' } });
  assert.deepEqual(mapDevinToolCall({ rawInput: { server_name: 'figma', tool_name: 'get', arguments: { id: 1 } }, _meta: meta('mcp_call_tool') }), {
    name: 'mcp__figma__get', input: { id: 1 },
  });
  assert.deepEqual(mapDevinToolCall({ rawInput: { title: 'Look', task: 'find it', profile: 'subagent_explore' }, _meta: meta('run_subagent') }), {
    name: 'Task', input: { description: 'Look', prompt: 'find it', subagent_type: 'subagent_explore' },
  });
  assert.deepEqual(mapDevinToolCall({ title: 'Fetch', kind: 'execute', rawInput: { command: 'ls' } }), { name: 'Bash', input: { command: 'ls', description: 'Fetch' } });
});

test('usage keeps cached input apart and skips subagent echoes', () => {
  assert.equal(normalizeDevinUsage({ _meta: { 'cognition.ai/inputTokens': 5, 'cognition.ai/subagent_context': {} } }), null);
  assert.deepEqual(normalizeDevinUsage({ size: 1000, _meta: { 'cognition.ai/inputTokens': 100, 'cognition.ai/outputTokens': 7, 'cognition.ai/cachedWriteTokens': 60 } }), {
    input_tokens: 40,
    output_tokens: 7,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 60,
    model_context_window: 1000,
  });
});

test('model catalog lists the session models with their effort levels', () => {
  const families = [
    { variants: [{ model_uid: 'swe-2-1-medium', cost_tier: 'Free' }, { model_uid: 'swe-2-1-low' }, { model_uid: 'swe-2-1-high' }, { model_uid: 'swe-2-1-low-lightning' }] },
    { variants: [{ model_uid: 'claude-opus-5-5-medium', cost_summary: '$4 / 1M Input' }] },
  ];
  assert.deepEqual(effortsForModel('swe-2-1-medium', families), ['low', 'medium', 'high']);
  assert.equal(effortsForModel('claude-opus-5-5-medium', families), undefined);
  const catalog = buildModelCatalog(CONFIG_OPTIONS, families);
  assert.equal(catalog.success, true);
  assert.equal(catalog.defaultModel, 'auto');
  assert.equal(catalog.currentModel, 'claude-opus-5-5-medium');
  assert.deepEqual(catalog.models.map((m) => m.id), ['auto', 'swe-2-1-medium', 'claude-opus-5-5-medium']);
  assert.match(catalog.models[0].description, /Claude Opus 5\.5/);
  assert.deepEqual(catalog.models[1], { id: 'swe-2-1-medium', label: 'SWE-2.1', description: 'Free', supportedReasoningEfforts: ['low', 'medium', 'high'] });
});

const FUSION_OPTIONS = CONFIG_OPTIONS.map((option) => (option.id !== 'model' ? option : {
  ...option,
  currentValue: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-high',
  options: [
    ...option.options,
    { value: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5' },
    { value: 'fusion-claude-opus-5-5-medium-sidekick-swe-2-high', name: 'Fusion (Claude Opus 5.5 Medium + SWE-2 High)' },
    { value: 'fusion-claude-sonnet-5-5-high-sidekick-swe-2-high', name: 'Fusion (Claude Sonnet 5.5 High + SWE-2 High)' },
  ],
}));

test('Fusion pairings are hidden from the catalog and never selected', async () => {
  assert.equal(isFusionModel('fusion-claude-opus-5-5-medium-sidekick-swe-2-high'), true);
  assert.equal(isFusionModel('claude-opus-5-5-medium'), false);
  assert.equal(fusionLeadModel('fusion-gpt-6-2-astra-high-sidekick-swe-2-1-medium'), 'gpt-6-2-astra-high');

  const catalog = buildModelCatalog(FUSION_OPTIONS, []);
  assert.deepEqual(catalog.models.map((m) => m.id), ['auto', 'swe-2-1-medium', 'claude-opus-5-5-medium', 'claude-sonnet-5-5-medium']);
  assert.equal(catalog.currentModel, 'claude-opus-5-5-medium');
  assert.match(catalog.models[0].description, /\(Claude Opus 5\.5\)/);

  const configCalls = async (sessionModel, model) => {
    const fake = fakeDevin({
      responses: {
        initialize: { agentCapabilities: { loadSession: true } },
        'session/new': {
          sessionId: 'calm-heron',
          configOptions: FUSION_OPTIONS.map((o) => (o.id === 'model' ? { ...o, currentValue: sessionModel } : o)),
        },
        'session/set_config_option': confirmChanges(FUSION_OPTIONS),
      },
    });
    await runTurn(fake, { model });
    return fake.received.filter((r) => r.method === 'session/set_config_option' && r.params.configId === 'model').map((r) => r.params.value);
  };
  // Devin Default on a Fusion `agent.model` runs the lead alone (its offered family variant).
  assert.deepEqual(await configCalls('fusion-claude-opus-5-5-medium-sidekick-swe-2-high', 'auto'), ['claude-opus-5-5-medium']);
  assert.deepEqual(await configCalls('fusion-claude-sonnet-5-5-high-sidekick-swe-2-high', ''), ['claude-sonnet-5-5-medium']);
  // A stale Fusion selection resolves to its lead; a plain default is left alone.
  assert.deepEqual(await configCalls('swe-2-1-medium', 'fusion-claude-opus-5-5-medium-sidekick-swe-2-high'), ['claude-opus-5-5-medium']);
  assert.deepEqual(await configCalls('claude-opus-5-5-medium', 'auto'), []);
});

test('history replay becomes Claude-shaped messages with filled-in tool cards', () => {
  const messages = buildHistoryMessages([
    update('user_message_chunk', { content: { type: 'text', text: 'Do it' }, _meta: { 'cognition.ai/eventId': '2', 'cognition.ai/timestamp': '2026-12-10T06:00:00Z' } }),
    update('agent_thought_chunk', { content: { type: 'text', text: 'Hmm' } }),
    update('tool_call', { toolCallId: 'w1', title: 'Wrote ./a', kind: 'edit', rawInput: { file_path: '/p/a' }, _meta: { 'cognition.ai/inferenceToolName': 'write' } }),
    update('tool_call_update', { toolCallId: 'w1', status: 'completed', content: [{ type: 'diff', path: '/p/a', newText: 'body' }] }),
    update('tool_call', { toolCallId: 't1', rawInput: { todos: [{ content: 'x', status: 'completed' }] }, _meta: { 'cognition.ai/inferenceToolName': 'todo_write' } }),
    update('agent_message_chunk', { content: { type: 'text', text: 'Do' } }),
    update('agent_message_chunk', { content: { type: 'text', text: 'ne' } }),
  ], 'abc');

  assert.deepEqual(messages.map((m) => [m.type, m.message.content[0].type]), [
    ['user', 'text'],
    ['assistant', 'thinking'],
    ['assistant', 'tool_use'],
    ['user', 'tool_result'],
    ['assistant', 'tool_use'],
    ['assistant', 'text'],
  ]);
  assert.equal(messages[0].timestamp, '2026-12-10T06:00:00Z');
  assert.match(messages[0].uuid, /^devin-abc-2-/);
  assert.deepEqual(messages[2].message.content[0], { type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: '/p/a', content: 'body' } });
  assert.equal(messages[3].message.content[0].content, 'Updated /p/a');
  assert.equal(messages[4].message.content[0].name, 'TodoWrite');
  assert.equal(messages[5].message.content[0].text, 'Done');
});

test('history keeps consecutive prompts distinct without splitting chunks from one event', () => {
  const chunk = (id, text) => update('user_message_chunk', {
    content: { type: 'text', text }, _meta: { 'cognition.ai/eventId': id },
  });
  const input = [chunk(1, 'foo'), chunk(1, 'bar'), chunk(2, 'foobar')];
  const replay = buildHistoryMessages(input, 'thread');
  assert.deepEqual(replay.map(row => row.message.content[0].text), ['foobar', 'foobar']);
  assert.notEqual(replay[0].uuid, replay[1].uuid);
  assert.deepEqual(buildHistoryMessages(input, 'thread'), replay);
});

test('replay and export prefer ACP message IDs and retain image-only turns', () => {
  const chunk = (messageId, text, eventId) => update('user_message_chunk', {
    messageId, content: { type: 'text', text }, _meta: { 'cognition.ai/eventId': eventId },
  });
  const chunks = [
    chunk(1, 'hel'), chunk(1, 'lo'), chunk(2, 'world'),
    update('user_message_chunk', { messageId: 3, content: { type: 'image', data: 'not exported' } }),
    chunk(4, 'same', 20), chunk(4, ' prompt', 21), chunk(5, 'next', 21),
    update('agent_message_chunk', { messageId: 'a', content: { type: 'text', text: 'first' } }),
    update('agent_message_chunk', { messageId: 'b', content: { type: 'text', text: 'second' } }),
  ];
  const rows = buildHistoryMessages(chunks, 'session');
  assert.deepEqual(rows.map(row => row.message.content[0].text),
    ['hello', 'world', '[Image attachment]', 'same prompt', 'next', 'first', 'second']);
  assert.equal(new Set(rows.map(row => row.uuid)).size, rows.length);
  assert.deepEqual(buildHistoryMessages(chunks, 'session'), rows);
});

test('history exhausts 21 pages and rejects cursor cycles instead of returning partial success', async () => {
  const fake = fakeDevin({ responses: {
    'session/list': ({ cursor }) => {
      const page = Number(cursor || 1);
      return { sessions: [{ sessionId: `s${page}` }], nextCursor: page < 21 ? String(page + 1) : null };
    },
  } });
  const result = await listSessions('/project', fake.createClient);
  assert.equal(result.sessionCount, 21);
  assert.ok(result.sessions.some(row => row.sessionId === 's21'));
  const cycle = fakeDevin({ responses: {
    'session/list': ({ cursor }) => ({ sessions: [], nextCursor: cursor === 'a' ? 'b' : 'a' }),
  } });
  await assert.rejects(listSessions('/project', cycle.createClient), /repeated.*cursor/);
  assert.equal(cycle.received.filter(r => r.method === 'session/list').length, 3);
  assert.ok(cycle.client.closed);
});

test('failed history queries are not successful empty lists, including a failed next page', async () => {
  for (const paged of [false, true]) {
    const fake = fakeDevin({ responses: {
      'session/list': ({ cursor }) => {
        if (paged && !cursor) return { sessions: [{ sessionId: 'one' }], nextCursor: 'next' };
        throw new Error('History unavailable');
      },
    } });
    await assert.rejects(listSessions('/work/project', fake.createClient), /History unavailable/);
    assert.ok(fake.client.closed);
  }
});

test('session list rows follow the shared history shape', () => {
  assert.deepEqual(mapSessionInfo({
    sessionId: 'quiet-fox',
    cwd: '/p',
    title: ' Fix it ',
    updatedAt: '2026-12-10T06:20:11+00:00',
    _meta: { 'cognition.ai/createdAt': '2026-12-10T06:03:30.000Z', 'cognition.ai/hasUserMessages': true },
  }, '/fallback'), {
    sessionId: 'quiet-fox',
    title: 'Fix it',
    lastTimestamp: '2026-12-10T06:20:11.000Z',
    cwd: '/p',
    provider: 'devin',
  });
});
