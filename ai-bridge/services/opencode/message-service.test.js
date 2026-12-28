import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildOpenCodeArgs,
  createOpenCodeEventDispatcher,
  parseOpenCodeEvent,
} from './message-service.js';

const SAMPLES_URL = new URL(
  '../../../docs/opencode/samples/opencode-1.18.32/',
  import.meta.url
);

/** Load a captured `opencode run --format json` sample as parsed event lines. */
function loadSampleLines(name) {
  const raw = readFileSync(new URL(`${name}.jsonl`, SAMPLES_URL), 'utf8');
  return raw.split('\n').filter((line) => line.trim());
}

test('buildOpenCodeArgs places prompt before -f so yargs does not swallow it', () => {
  const args = buildOpenCodeArgs({
    message: '这是什么',
    imagePaths: ['/tmp/cc-gui-cli-images/a.png'],
  });
  assert.deepEqual(args, [
    'run',
    '--format',
    'json',
    '--thinking',
    '这是什么',
    '-f',
    '/tmp/cc-gui-cli-images/a.png',
  ]);
  const promptIdx = args.indexOf('这是什么');
  const fileFlagIdx = args.indexOf('-f');
  assert.ok(promptIdx > 0);
  assert.ok(fileFlagIdx > promptIdx, 'prompt must precede -f');
});

test('buildOpenCodeArgs supports multiple images after prompt', () => {
  const args = buildOpenCodeArgs({
    message: 'describe both',
    model: 'provider/model',
    sessionId: 'ses_abc',
    imagePaths: ['/tmp/a.png', '/tmp/b.png'],
  });
  assert.deepEqual(args, [
    'run',
    '--format',
    'json',
    '--thinking',
    '--model',
    'provider/model',
    '--session',
    'ses_abc',
    'describe both',
    '-f',
    '/tmp/a.png',
    '-f',
    '/tmp/b.png',
  ]);
});

test('buildOpenCodeArgs without images keeps prompt as last positional', () => {
  const args = buildOpenCodeArgs({ message: 'hello' });
  assert.deepEqual(args, ['run', '--format', 'json', '--thinking', 'hello']);
});

test('buildOpenCodeArgs omits --thinking when thinking toggle is off', () => {
  const args = buildOpenCodeArgs({ message: 'hello', thinking: false });
  assert.deepEqual(args, ['run', '--format', 'json', 'hello']);
  assert.ok(!args.includes('--thinking'));
});

test('buildOpenCodeArgs maps bypassPermissions to --auto', () => {
  const args = buildOpenCodeArgs({ message: 'hello', autoApprove: true });
  assert.deepEqual(args, ['run', '--format', 'json', '--thinking', '--auto', 'hello']);
});

test('parseOpenCodeEvent classifies 1.18 part-typed events', () => {
  const [toolLine] = loadSampleLines('tool-call-turn').filter(
    (line) => JSON.parse(line).type === 'tool_use'
  );
  const toolEvent = parseOpenCodeEvent(toolLine);
  assert.equal(toolEvent.kind, 'tool');
  assert.equal(toolEvent.name, 'bash');
  assert.equal(toolEvent.id, 'call_2b401be8a6be4077ba939fae', 'callID wins over part.id');
  assert.equal(toolEvent.status, 'completed');
  assert.equal(toolEvent.content, 'hello-from-opencode\n');
  assert.equal(toolEvent.isError, false);
  assert.deepEqual(toolEvent.input, { command: 'echo hello-from-opencode' });

  const [reasoningLine] = loadSampleLines('thinking-turn-with-flag').filter(
    (line) => JSON.parse(line).type === 'reasoning'
  );
  const thought = parseOpenCodeEvent(reasoningLine);
  assert.equal(thought.kind, 'thought');
  assert.match(thought.data, /17\*23/);

  const textLine = loadSampleLines('long-text-turn').find(
    (line) => JSON.parse(line).type === 'text'
  );
  const text = parseOpenCodeEvent(textLine);
  assert.equal(text.kind, 'text');
  assert.ok(text.data.length > 500, 'full text arrives in a single part');
  assert.ok(text.partId, 'part id present for delta dedup');
});

test('only OpenCode event and part IDs can identify the conversation', () => {
  const parse = event => parseOpenCodeEvent(JSON.stringify(event)).sessionId;
  for (const key of ['sessionID', 'sessionId', 'session_id']) {
    assert.equal(parse({ [key]: ' ses_main ' }), 'ses_main');
    assert.equal(parse({ part: { [key]: ' ses_main ' } }), 'ses_main');
    assert.ok(!parse({ [key]: 'ses_main\n', part: { sessionID: 'ses_other' } }));
    for (const field of ['input', 'output', 'metadata', 'result']) {
      assert.ok(!parse({ type: 'tool_result', [field]: { [key]: 'ses_other' } }));
    }
  }
});

test('parseOpenCodeEvent surfaces structured errors', () => {
  const errorLine = JSON.stringify({
    type: 'error',
    sessionID: 'ses_x',
    error: { name: 'APIError', data: { message: 'Upstream request failed' } },
  });
  const event = parseOpenCodeEvent(errorLine);
  assert.equal(event.kind, 'error');
  assert.equal(event.message, 'Upstream request failed');
});

function recordingSink() {
  const calls = [];
  return {
    calls,
    contentDelta: (text) => calls.push(['contentDelta', text]),
    thinkingDelta: (text) => calls.push(['thinkingDelta', text]),
    toolUse: (event) => calls.push(['toolUse', event]),
    toolResult: (event) => calls.push(['toolResult', event]),
    usage: (usage) => calls.push(['usage', usage]),
    sendError: (message) => calls.push(['sendError', message]),
  };
}

test('id-less structured calls get distinct IDs and each result pairs with its own call', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  for (const output of ['first', 'second']) {
    const event = parseOpenCodeEvent(JSON.stringify({
      part: { type: 'tool', tool: 'lookup', state: { status: 'completed', output } },
    }));
    assert.match(event.id, /^opencode-tool-\d+$/);
    dispatch(event);
  }

  assert.deepEqual(sink.calls.map(([type]) => type), ['toolUse', 'toolResult', 'toolUse', 'toolResult']);
  const [first, second] = [sink.calls[0][1].id, sink.calls[2][1].id];
  assert.notEqual(first, second);
  assert.deepEqual(sink.calls[1][1], { toolUseId: first, content: 'first', isError: false });
  assert.deepEqual(sink.calls[3][1], { toolUseId: second, content: 'second', isError: false });
});

test('repeated terminal snapshots emit one pair per dispatcher and prefer callID to part ID', () => {
  const start = { type: 'tool', id: 'part-1', callID: 'call-1', tool: 'read' };
  const done = { ...start, state: { status: 'completed', output: { size: 2 } } };
  for (const sessionID of ['session-a', 'session-b']) {
    const sink = recordingSink();
    const dispatch = createOpenCodeEventDispatcher(sink);
    for (const part of [start, start, done, done]) {
      const event = parseOpenCodeEvent(JSON.stringify({ sessionID, part }));
      assert.equal(event.sessionId, sessionID);
      dispatch(event);
    }
    assert.deepEqual(sink.calls, [
      ['toolUse', { id: 'call-1', name: 'read', input: {} }],
      ['toolResult', { toolUseId: 'call-1', content: '{"size":2}', isError: false }],
    ]);
  }
});

test('legacy tool failures keep the call ID and session-only and error envelopes still pass through', () => {
  const parse = (event) => parseOpenCodeEvent(JSON.stringify({ session_id: 'ses_x', ...event }));
  assert.deepEqual(parse({}), { kind: 'session', sessionId: 'ses_x' });
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  dispatch(parse({ type: 'tool_call', id: 'legacy', name: 'read', input: 'not-json' }));
  dispatch(parse({ type: 'tool_result', tool_id: 'legacy', error: { message: 'missing file' } }));
  dispatch(parse({ type: 'session.error', error: 'disconnected' }));
  assert.deepEqual(sink.calls, [
    ['toolUse', { kind: 'tool_use', id: 'legacy', name: 'read', input: { raw: 'not-json' }, sessionId: 'ses_x' }],
    ['toolResult', { toolUseId: 'legacy', content: 'missing file', isError: true }],
    ['sendError', 'disconnected'],
  ]);
});

test('dispatcher replays tool turn as paired tool_use + tool_result on one callID', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  for (const line of loadSampleLines('tool-call-turn')) {
    dispatch(parseOpenCodeEvent(line));
  }

  const toolUses = sink.calls.filter(([type]) => type === 'toolUse');
  const toolResults = sink.calls.filter(([type]) => type === 'toolResult');
  assert.equal(toolUses.length, 1, 'exactly one tool_use card');
  assert.equal(toolResults.length, 1, 'exactly one paired tool_result');

  const [, use] = toolUses[0];
  const [, result] = toolResults[0];
  assert.equal(use.name, 'bash');
  assert.equal(use.id, result.toolUseId, 'pair shares the model-side callID');
  assert.equal(use.id, 'call_2b401be8a6be4077ba939fae');
  assert.deepEqual(use.input, { command: 'echo hello-from-opencode' });
  assert.equal(result.content, 'hello-from-opencode\n');
  assert.equal(result.isError, false);

  // Tool pair precedes the final text.
  const firstTextIdx = sink.calls.findIndex(([type]) => type === 'contentDelta');
  const toolResultIdx = sink.calls.findIndex(([type]) => type === 'toolResult');
  assert.ok(toolResultIdx < firstTextIdx, 'tool result arrives before the text step');
});

test('dispatcher replays thinking turn with thinking deltas', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  for (const line of loadSampleLines('thinking-turn-with-flag')) {
    dispatch(parseOpenCodeEvent(line));
  }
  const thoughts = sink.calls.filter(([type]) => type === 'thinkingDelta');
  assert.equal(thoughts.length, 1);
  assert.match(thoughts[0][1], /391/);
});

test('dispatcher emits long text exactly once (no duplication on re-push)', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  const lines = loadSampleLines('long-text-turn');
  for (const line of lines) {
    dispatch(parseOpenCodeEvent(line));
  }
  // Replay the same lines: a future version re-pushing cumulative parts must
  // not double the text.
  for (const line of lines) {
    dispatch(parseOpenCodeEvent(line));
  }
  const texts = sink.calls.filter(([type]) => type === 'contentDelta');
  assert.equal(texts.length, 1, 'same part id re-push emits nothing new');
  assert.ok(texts[0][1].length > 500);
});

test('dispatcher emits novel suffix for cumulative re-push of a part', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  const partId = 'prt_x';
  dispatch({ kind: 'text', data: 'Hello', partId });
  dispatch({ kind: 'text', data: 'Hello, world', partId });
  const texts = sink.calls.filter(([type]) => type === 'contentDelta').map(([, text]) => text);
  assert.deepEqual(texts, ['Hello', ', world']);
});

test('dispatcher keeps legacy two-phase tool events working', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  dispatch(parseOpenCodeEvent(JSON.stringify({
    type: 'tool_use',
    sessionID: 'ses_x',
    id: 'call_legacy_1',
    name: 'read',
    input: { file: '/a.txt' },
  })));
  dispatch(parseOpenCodeEvent(JSON.stringify({
    type: 'tool_result',
    sessionID: 'ses_x',
    tool_id: 'call_legacy_1',
    output: 'file contents',
  })));

  const toolUses = sink.calls.filter(([type]) => type === 'toolUse');
  const toolResults = sink.calls.filter(([type]) => type === 'toolResult');
  assert.equal(toolUses.length, 1);
  assert.equal(toolUses[0][1].name, 'read');
  assert.equal(toolResults[0][1].toolUseId, 'call_legacy_1');
});

test('dispatcher tolerates a slow tool (no intermediate events) as a clean pair', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  for (const line of loadSampleLines('slow-tool-turn')) {
    dispatch(parseOpenCodeEvent(line));
  }
  const toolUses = sink.calls.filter(([type]) => type === 'toolUse');
  const toolResults = sink.calls.filter(([type]) => type === 'toolResult');
  assert.equal(toolUses.length, 1);
  assert.equal(toolResults.length, 1);
  assert.equal(toolUses[0][1].id, toolResults[0][1].toolUseId);
});

test('parseOpenCodeEvent and dispatcher emit usage on step_finish events', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  for (const line of loadSampleLines('tool-call-turn')) {
    dispatch(parseOpenCodeEvent(line));
  }
  const usages = sink.calls.filter(([type]) => type === 'usage').map(([, u]) => u);
  assert.equal(usages.length, 2, 'two step_finish events in tool-call-turn');
  assert.deepEqual(usages[0], {
    input_tokens: 8725,
    output_tokens: 23,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    total_tokens: 8759,
    thinking_tokens: 11,
    cost_usd: 0,
  });
  assert.deepEqual(usages[1], {
    input_tokens: 6723,
    output_tokens: 8,
    cache_read_input_tokens: 2048,
    cache_creation_input_tokens: 0,
    total_tokens: 8794,
    thinking_tokens: 15,
    cost_usd: 0,
  });
});

test('parseOpenCodeEvent classifies legacy reasoning/thinking delta events as thoughts', () => {
  const cases = [
    { type: 'reasoning_delta', delta: 'checking files' },
    { type: 'thinking_delta', delta: 'step 1' },
    { type: 'reasoning_text', text: 'step 2' },
    { type: 'thinking_message', text: 'step 3' },
  ];
  for (const payload of cases) {
    const event = parseOpenCodeEvent(JSON.stringify(payload));
    assert.equal(event.kind, 'thought', `expected thought for ${payload.type}`);
    assert.equal(event.data, payload.delta ?? payload.text);
  }

  // Positive control: standard text deltas remain visible text.
  const textEvent = parseOpenCodeEvent(JSON.stringify({ type: 'text_delta', delta: 'hello' }));
  assert.equal(textEvent.kind, 'text');
  assert.equal(textEvent.data, 'hello');
});

test('dispatcher emits error toolResult for 1.x tool parts with status failed', () => {
  const sink = recordingSink();
  const dispatch = createOpenCodeEventDispatcher(sink);
  dispatch(parseOpenCodeEvent(JSON.stringify({
    type: 'tool_use',
    sessionID: 'ses_x',
    part: {
      type: 'tool',
      callID: 'call_failed_1',
      tool: 'bash',
      state: {
        status: 'failed',
        input: { command: 'false' },
        error: 'exit status 1',
      },
    },
  })));

  const toolUses = sink.calls.filter(([type]) => type === 'toolUse');
  const toolResults = sink.calls.filter(([type]) => type === 'toolResult');
  assert.equal(toolUses.length, 1);
  assert.equal(toolUses[0][1].id, 'call_failed_1');
  assert.equal(toolResults.length, 1, 'failed 1.x tool part must emit toolResult');
  assert.deepEqual(toolResults[0][1], {
    toolUseId: 'call_failed_1',
    content: 'exit status 1',
    isError: true,
  });
});

