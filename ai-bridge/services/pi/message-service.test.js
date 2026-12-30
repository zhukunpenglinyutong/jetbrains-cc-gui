import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPiArgs, buildPiRpcArgs, preparePiPrompt, createPiEventProcessor } from './message-service.js';
import { cleanupMaterializedImagePaths } from '../../utils/cli-image-input.js';
import { ompPrintToolPolicy } from '../omp/print-tool-policy.js';

const CHANNEL_MANAGER_PATH = fileURLToPath(new URL('../../channel-manager.js', import.meta.url));

/** Cross-platform fake PI CLI launcher using process.execPath (runs on POSIX and Windows). */
function writeFakePiCli(dir, scriptBody) {
  const entry = join(dir, 'fake-pi.mjs');
  writeFileSync(entry, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmd = join(dir, 'fake-pi.cmd');
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(dir, 'fake-pi');
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, 'utf8');
  chmodSync(sh, 0o755);
  return sh;
}

function createRecorder() {
  const events = {
    sessionIds: [],
    contentDeltas: [],
    thinkingDeltas: [],
    toolUses: [],
    toolResults: [],
    usages: [],
    errors: [],
  };
  const processor = createPiEventProcessor({
    sessionId: (id) => events.sessionIds.push(id),
    contentDelta: (delta) => events.contentDeltas.push(delta),
    thinkingDelta: (delta) => events.thinkingDeltas.push(delta),
    toolUse: (tool) => events.toolUses.push(tool),
    toolResult: (res) => events.toolResults.push(res),
    usage: (usage) => events.usages.push(usage),
    sendError: (err) => events.errors.push(err),
  });
  return { events, processor };
}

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
  for (const sessionId of ['', '   ', '.', '..', '../other', 'a/b', 'a\\b', '--inject', 'id\nline2', 'id\r\nline2']) {
    const args = buildPiArgs({ message: 'hi', sessionId });
    assert.deepEqual(args, ['--print', '--mode', 'json', 'hi'], `sessionId=${JSON.stringify(sessionId)}`);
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

test('buildPiArgs drops default model aliases, flag-like or newline models, and unknown thinking levels', () => {
  for (const model of ['auto', '--evil-flag', '  -p  ', 'provider/model\ninjected', 'provider/model\r\n--flag']) {
    const args = buildPiArgs({
      message: 'hi',
      model,
      reasoningEffort: 'ludicrous',
    });
    assert.deepEqual(args, ['--print', '--mode', 'json', 'hi'], `model=${JSON.stringify(model)}`);
  }
});

test('createPiEventProcessor surfaces error after exhausted auto-retries', () => {
  const { events, processor } = createRecorder();
  const tlsErr = 'Connection error.: unable to verify the first certificate (UNABLE_TO_VERIFY_LEAF_SIGNATURE)';
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 'sess-1' }),
    JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [], usage: { input: 0, output: 0 }, stopReason: 'error', errorMessage: tlsErr },
    }),
    JSON.stringify({ type: 'agent_end', messages: [], willRetry: true }),
    JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: tlsErr }),
    JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [], usage: { input: 0, output: 0 }, stopReason: 'error', errorMessage: tlsErr },
    }),
    JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }),
    JSON.stringify({ type: 'auto_retry_end', success: false, attempt: 3, finalError: tlsErr }),
    JSON.stringify({ type: 'agent_settled', aborted: false }),
  ];

  for (const line of lines) processor.processLine(line);
  // Error is buffered until stream completion so retries do not abort the turn early.
  assert.deepEqual(events.errors, []);
  assert.deepEqual(events.usages, []);
  assert.deepEqual(events.sessionIds, ['sess-1']);

  assert.equal(processor.flush(), true);
  assert.deepEqual(events.errors, [tlsErr]);
  // Flushing again must not emit a duplicate error.
  assert.equal(processor.flush(), false);
  assert.deepEqual(events.errors, [tlsErr]);
});

test('createPiEventProcessor surfaces non-retryable assistant error without auto_retry_end', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401 Unauthorized' },
  }));
  processor.processLine(JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }));
  processor.processLine(JSON.stringify({ type: 'agent_settled', aborted: false }));

  assert.equal(processor.flush(), true);
  assert.deepEqual(events.errors, ['401 Unauthorized']);
});

test('createPiEventProcessor clears transient error when a retry succeeds', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' },
  }));
  processor.processLine(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: '529 overloaded' }));
  processor.processLine(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Hi!' },
  }));
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Hi!' }], usage: { input: 10, output: 2 }, stopReason: 'stop' },
  }));
  processor.processLine(JSON.stringify({ type: 'auto_retry_end', success: true, attempt: 1 }));
  processor.processLine(JSON.stringify({ type: 'agent_settled', aborted: false }));

  assert.equal(processor.flush(), false);
  assert.deepEqual(events.errors, []);
  assert.deepEqual(events.contentDeltas, ['Hi!']);
  assert.deepEqual(events.usages, [{ input: 10, output: 2 }]);
});

test('createPiEventProcessor prefers structured JSON error over generic CLI exit error and deduplicates', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Model not found' },
  }));

  assert.equal(processor.reportCliError('PI CLI exited with code 1'), true);
  assert.equal(processor.flush(), false);
  assert.deepEqual(events.errors, ['Model not found']);
});

test('createPiEventProcessor reports generic CLI error when no JSON error was seen', () => {
  const { events, processor } = createRecorder();
  assert.equal(processor.reportCliError('PI CLI exited with code 2'), true);
  assert.equal(processor.flush(), false);
  assert.deepEqual(events.errors, ['PI CLI exited with code 2']);
});

test('createPiEventProcessor uses fallback message when stopReason=error lacks errorMessage and ignores aborted', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error' },
  }));
  assert.equal(processor.flush(), true);
  assert.deepEqual(events.errors, ['PI request failed']);

  const { events: abortEvents, processor: abortProcessor } = createRecorder();
  abortProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'aborted' },
  }));
  assert.equal(abortProcessor.flush(), false);
  assert.deepEqual(abortEvents.errors, []);
});

test('createPiEventProcessor surfaces unrecovered overflow compaction_end failure and ignores threshold compaction failure', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'overflow',
    aborted: false,
    willRetry: false,
    errorMessage: 'Context window exceeded',
  }));
  assert.equal(processor.flush(), true);
  assert.deepEqual(events.errors, ['Context window exceeded']);

  // Overflow failure without errorMessage falls back to default error text.
  const { events: overflowFallbackEvents, processor: overflowFallback } = createRecorder();
  overflowFallback.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'overflow',
    aborted: false,
    willRetry: false,
  }));
  assert.equal(overflowFallback.flush(), true);
  assert.deepEqual(overflowFallbackEvents.errors, ['PI request failed']);

  // Background threshold compaction failure after a successful reply must not fail the turn.
  const { events: okEvents, processor: okProcessor } = createRecorder();
  okProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' },
  }));
  okProcessor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'threshold',
    aborted: false,
    willRetry: false,
    errorMessage: 'Auto-compaction failed: network error',
  }));
  assert.equal(okProcessor.flush(), false);
  assert.deepEqual(okEvents.errors, []);

  // Background threshold compaction failure after a primary error must not overwrite the primary error.
  const { events: primaryEvents, processor: primaryProcessor } = createRecorder();
  primaryProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'TLS certificate error' },
  }));
  primaryProcessor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'threshold',
    aborted: false,
    willRetry: false,
    errorMessage: 'Auto-compaction failed: TLS certificate error',
  }));
  assert.equal(primaryProcessor.flush(), true);
  assert.deepEqual(primaryEvents.errors, ['TLS certificate error']);

  // Compaction cancelled by an extension hook (aborted=true) must not erase the primary provider error.
  const { events: hookCancelEvents, processor: hookCancelProcessor } = createRecorder();
  hookCancelProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Context limit reached' },
  }));
  hookCancelProcessor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'overflow',
    aborted: true,
    willRetry: false,
  }));
  hookCancelProcessor.processLine(JSON.stringify({ type: 'agent_settled', aborted: false }));
  assert.equal(hookCancelProcessor.flush(), true);
  assert.deepEqual(hookCancelEvents.errors, ['Context limit reached']);

  // Post-turn auto overflow compaction after a completed stopReason=stop reply must not fail the reply.
  const { events: postOverflowEvents, processor: postOverflowProcessor } = createRecorder();
  postOverflowProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stopReason: 'stop' },
  }));
  postOverflowProcessor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'overflow',
    aborted: false,
    willRetry: false,
    errorMessage: 'Auto-compaction failed',
  }));
  assert.equal(postOverflowProcessor.flush(), false);
  assert.deepEqual(postOverflowEvents.errors, []);

  // Compact-and-retry (willRetry=true) notifies retryStart and awaits its outcome.
  let retryStarts = 0;
  const retryErrors = [];
  const compactRetryProcessor = createPiEventProcessor({
    retryStart: () => { retryStarts += 1; },
    sendError: (err) => retryErrors.push(err),
  });
  compactRetryProcessor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'overflow',
    aborted: false,
    willRetry: true,
  }));
  assert.equal(retryStarts, 1);
  assert.equal(compactRetryProcessor.flush(), true);
  assert.deepEqual(retryErrors, ['PI response stream ended before the retry completed']);
});

test('createPiEventProcessor clears pending error on in-protocol abort and skips usage for aborted/pending', () => {
  // Retry cancelled during backoff emits auto_retry_end(success=false) followed by agent_settled(aborted=true).
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' },
  }));
  processor.processLine(JSON.stringify({
    type: 'auto_retry_end',
    success: false,
    attempt: 1,
    finalError: 'Retry cancelled',
  }));
  processor.processLine(JSON.stringify({ type: 'agent_settled', aborted: true }));
  processor.processLine(JSON.stringify({
    type: 'agent_end',
    messages: [{ role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' }],
  }));
  assert.equal(processor.isAborted(), true);
  assert.equal(processor.reportCliError('PI CLI exited with code 1'), false);
  assert.equal(processor.flush(), false);
  assert.deepEqual(events.errors, []);

  // Attempt 1 error followed by attempt 2 stopReason=aborted must clear pending error and skip usage.
  const { events: abortedEvents, processor: abortedProcessor } = createRecorder();
  abortedProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' },
  }));
  abortedProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], usage: { input: 5, output: 0 }, stopReason: 'aborted' },
  }));
  assert.equal(abortedProcessor.isAborted(), true);
  assert.equal(abortedProcessor.flush(), false);
  assert.deepEqual(abortedEvents.errors, []);
  assert.deepEqual(abortedEvents.usages, []);

  // message_update error with reason=aborted also clears any earlier transient error.
  const { events: updateAbortEvents, processor: updateAbortProcessor } = createRecorder();
  updateAbortProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'transient' },
  }));
  updateAbortProcessor.processLine(JSON.stringify({
    type: 'message_update',
    assistantMessageEvent: { type: 'error', reason: 'aborted' },
  }));
  assert.equal(updateAbortProcessor.isAborted(), true);
  assert.equal(updateAbortProcessor.flush(), false);
  assert.deepEqual(updateAbortEvents.errors, []);
});

test('createPiEventProcessor preserves real CLI stderr when JSON stopReason=error lacks errorMessage', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error' },
  }));
  assert.equal(processor.reportCliError('PI CLI exited with code 1\nECONNREFUSED 127.0.0.1:443'), true);
  assert.equal(processor.flush(), false);
  assert.deepEqual(events.errors, ['PI CLI exited with code 1\nECONNREFUSED 127.0.0.1:443']);
});

test('createPiEventProcessor ignores unattributed stderr after a retry', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' },
  }));
  processor.processLine(JSON.stringify({ type: 'auto_retry_start', attempt: 1 }));
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', stopReason: 'error' },
  }));
  assert.equal(processor.flush('529 overloaded\nBad credentials'), true);
  assert.deepEqual(events.errors, ['PI request failed']);
});

test('createPiEventProcessor surfaces unrecovered stopReason=length and clears it when recovery succeeds', () => {
  const { events: truncatedEvents, processor: truncatedProcessor } = createRecorder();
  truncatedProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'cut off' }], usage: { input: 10, output: 100 }, stopReason: 'length' },
  }));
  assert.equal(truncatedProcessor.flush(), true);
  assert.equal(truncatedEvents.errors.length, 1);
  assert.match(truncatedEvents.errors[0], /truncated.*stopReason=length/i);

  const { events: recoveredEvents, processor: recoveredProcessor } = createRecorder();
  recoveredProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'cut off' }], stopReason: 'length' },
  }));
  recoveredProcessor.processLine(JSON.stringify({
    type: 'compaction_end',
    reason: 'overflow',
    aborted: false,
    willRetry: true,
    result: { summary: 'compacted' },
  }));
  recoveredProcessor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [{ type: 'text', text: 'complete' }], stopReason: 'stop' },
  }));
  assert.equal(recoveredProcessor.flush(), false);
  assert.deepEqual(recoveredEvents.errors, []);
});

test('createPiEventProcessor extracts nested and fallback fields from error events', () => {
  const cases = [
    [{ type: 'error', error: {}, message: 'TLS error' }, 'TLS error'],
    [{ type: 'error', error: '', errorMessage: 'Auth error' }, 'Auth error'],
    [{ type: 'error', error: { name: 'UnknownError' }, message: 'TLS handshake failed' }, 'TLS handshake failed'],
    [{ type: 'error', error: { name: 'UnknownError', data: { message: 'Model quota exceeded' } } }, 'Model quota exceeded'],
    [{ type: 'error', error: { name: 'RateLimitError' } }, 'RateLimitError'],
    [{ type: 'error' }, 'PI request failed'],
  ];
  for (const [payload, expected] of cases) {
    const { events, processor } = createRecorder();
    processor.processLine(JSON.stringify(payload));
    assert.equal(processor.flush(), true);
    assert.deepEqual(events.errors, [expected]);
  }
});

test('createPiEventProcessor handles multi-turn tool calls without false errors and surfaces later turn failure', () => {
  const { events, processor } = createRecorder();
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], usage: { input: 20, output: 5 }, stopReason: 'toolUse' },
  }));
  processor.processLine(JSON.stringify({
    type: 'tool_execution_start',
    toolCallId: 'call-1',
    toolName: 'bash',
    args: { command: 'false' },
  }));
  processor.processLine(JSON.stringify({
    type: 'tool_execution_end',
    toolCallId: 'call-1',
    isError: true,
    result: { content: [{ type: 'text', text: 'exit 1' }] },
  }));
  processor.processLine(JSON.stringify({
    type: 'message_end',
    message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Rate limit exceeded' },
  }));
  assert.equal(events.toolUses.length, 1);
  assert.equal(events.toolResults.length, 1);
  assert.equal(events.toolResults[0].isError, true);
  assert.equal(processor.flush(), true);
  assert.deepEqual(events.errors, ['Rate limit exceeded']);
});

test('createPiEventProcessor rejects unsafe or newline-injected session IDs', () => {
  const { events, processor } = createRecorder();
  for (const badId of ['', '   ', '../escape', 'a/b', '--flag-id', 'id\n[SEND_ERROR] {"error":"fake"}', 'id\r\nnext']) {
    processor.processLine(JSON.stringify({ type: 'session', id: badId }));
  }
  processor.processLine(JSON.stringify({ type: 'session', id: '  valid-session-123  ' }));
  assert.deepEqual(events.sessionIds, ['valid-session-123']);
});

test('createPiEventProcessor pairs ID-less tool calls within each stream', () => {
  const { events: first, processor: firstProcessor } = createRecorder();
  const { events: second, processor: secondProcessor } = createRecorder();
  const start = JSON.stringify({ type: 'tool_execution_start', toolName: 'read', args: {} });
  const finish = JSON.stringify({ type: 'tool_execution_end', toolName: 'read', result: 'file contents' });
  firstProcessor.processLine(start);
  secondProcessor.processLine(start);
  secondProcessor.processLine(finish);
  firstProcessor.processLine(finish);
  assert.ok(first.toolUses[0].id);
  assert.notEqual(first.toolUses[0].id, second.toolUses[0].id);
  assert.equal(first.toolResults[0].toolUseId, first.toolUses[0].id);
  assert.equal(second.toolResults[0].toolUseId, second.toolUses[0].id);
});

test('Pi completes a terminal tool batch only after all tools request termination and the agent settles', () => {
  const message = { role: 'assistant', stopReason: 'toolUse' };
  const unfinished = 'PI response stream ended before the assistant completed';
  const cases = [
    { results: [true], settled: true, expected: unfinished }, // A started tool has no result yet.
    { results: [true, true], settled: false, expected: unfinished },
    { results: [false, true], settled: true, expected: unfinished },
    { results: [true, false], settled: true, expected: unfinished },
    { results: [true, true], settled: true, expected: '' },
  ];
  for (const { results, settled, expected } of cases) {
    const { events, processor } = createRecorder();
    const emit = (event) => processor.processLine(JSON.stringify(event));
    emit({ type: 'turn_start' });
    emit({ type: 'message_end', message });
    for (const toolCallId of ['first', 'second']) {
      emit({ type: 'tool_execution_start', toolCallId, toolName: 'read' });
    }
    results.forEach((terminate, index) => {
      const toolCallId = ['second', 'first'][index];
      emit({ type: 'tool_execution_end', toolCallId, result: { terminate, content: [] } });
    });
    emit({ type: 'turn_end', message });
    emit({ type: 'agent_end', messages: [message] });
    if (settled) emit({ type: 'agent_settled', aborted: false });
    assert.equal(processor.resolveError(), expected);
    assert.equal(events.toolResults[0].toolUseId, 'second');
  }
});

test('Pi only counts top-level tools for termination and still emits nested calls and results', () => {
  for (const terminate of [true, false]) {
    const { events, processor } = createRecorder();
    const message = { role: 'assistant', stopReason: 'toolUse' };
    const outer = { toolCallId: 'outer', toolName: 'complete' };
    const helper = { toolCallId: 'outer/1', toolName: 'read', parentToolCallId: 'outer' };
    for (const event of [
      { type: 'message_end', message },
      { type: 'tool_execution_start', ...outer },
      { type: 'tool_execution_start', ...helper },
      { type: 'tool_execution_end', ...helper, result: { terminate: !terminate } },
      { type: 'tool_execution_end', ...outer, result: { terminate } },
      { type: 'turn_end', message },
      { type: 'agent_end', messages: [message] },
      { type: 'agent_settled', aborted: false },
    ]) processor.processLine(JSON.stringify(event));
    assert.equal(processor.hasPendingError(), !terminate);
    assert.deepEqual(events.toolUses.map((tool) => tool.id), ['outer', 'outer/1']);
    assert.deepEqual(events.toolResults.map((result) => result.toolUseId), ['outer/1', 'outer']);
  }
});

test('only a successful OMP yield result completes tool use at agent_end', () => {
  const message = { role: 'assistant', stopReason: 'toolUse' };
  for (const [provider, toolName, status, isError, complete] of [
    ['omp', 'yield', 'success', false, true],
    ['omp', 'yield', 'error', false, false],
    ['omp', 'yield', 'success', true, false],
    ['omp', 'read', 'success', false, false],
    ['pi', 'yield', 'success', false, false],
  ]) {
    const processor = createPiEventProcessor({}, provider === 'omp' ? ompPrintToolPolicy : undefined);
    const tool = { toolName, toolCallId: 'tool1' };
    const result = { details: { status, type: 'result' } };
    for (const event of [
      { type: 'message_end', message },
      { type: 'tool_execution_start', ...tool },
      { type: 'tool_execution_end', ...tool, result, isError },
      { type: 'turn_end', message },
    ]) processor.processLine(JSON.stringify(event));
    assert.equal(processor.hasPendingError(), true);
    processor.processLine(JSON.stringify({ type: 'agent_end', messages: [message] }));
    assert.equal(processor.hasPendingError(), !complete);
  }
});

test('Pi resumes an aborted attempt only on a new turn and never after a run-level cancellation', () => {
  for (const cancelled of [false, true]) {
    const { processor, events } = createRecorder();
    const emit = (event) => processor.processLine(JSON.stringify(event));
    const message = { role: 'assistant', stopReason: 'aborted' };
    const delta = (text) => emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
    emit({ type: 'turn_start' });
    emit({ type: 'message_end', message });
    emit({ type: 'turn_end', message });
    emit({ type: 'agent_end', messages: [message] });
    if (cancelled) emit({ type: 'agent_settled', aborted: true });
    delta('Stale');
    assert.equal(processor.isAborted(), true);
    emit({ type: 'agent_start' });
    emit({ type: 'turn_start' });
    assert.equal(processor.hasPendingError(), !cancelled);
    emit({ type: 'message_start', message: { role: 'assistant', stopReason: 'pending' } });
    delta('Follow-up');
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
    emit({ type: 'agent_settled', aborted: false });
    assert.equal(processor.isAborted(), cancelled);
    assert.deepEqual(events.contentDeltas, cancelled ? [] : ['Follow-up']);
    assert.equal(processor.resolveError(), '');
  }
});

test('Pi checkpoints successful tool turns and discards a superseded attempt once', () => {
  for (const stopReason of ['length', 'error', 'aborted']) {
    const changes = [];
    const processor = createPiEventProcessor({
      attemptComplete: () => changes.push('complete'),
      attemptDiscard: () => changes.push('discard'),
    });
    const emit = (event) => processor.processLine(JSON.stringify(event));
    const message = { role: 'assistant', stopReason };
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } });
    emit({ type: 'turn_start' });
    emit({ type: 'message_end', message });
    emit({ type: 'turn_end', message });
    emit({ type: 'agent_end', messages: [message] });
    if (stopReason === 'error') emit({ type: 'auto_retry_start' });
    if (stopReason === 'length') emit({ type: 'compaction_end', willRetry: true });
    emit({ type: 'turn_start' });
    emit({ type: 'message_start', message: { role: 'assistant', stopReason: 'pending' } });
    emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } });
    assert.deepEqual(changes, ['complete', 'discard', 'complete']);
  }
});

test('Pi tracks a queued turn before an assistant message starts after a successful retry', () => {
  const { processor } = createRecorder();
  const emit = (event) => processor.processLine(JSON.stringify(event));
  const assistant = { role: 'assistant', stopReason: 'stop' };
  const user = { role: 'user', content: 'Follow-up' };
  emit({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } });
  emit({ type: 'auto_retry_start', attempt: 1 });
  emit({ type: 'turn_start' });
  emit({ type: 'message_end', message: assistant });
  emit({ type: 'auto_retry_end', success: true, attempt: 1 });
  emit({ type: 'turn_end', message: assistant });
  assert.equal(processor.resolveError(), '');

  emit({ type: 'turn_start' });
  emit({ type: 'message_start', message: user });
  emit({ type: 'message_end', message: user });
  assert.equal(processor.resolveError(), 'PI response stream ended before the assistant completed');
  emit({ type: 'message_end', message: assistant });
  emit({ type: 'turn_end', message: assistant });
  emit({ type: 'agent_settled', aborted: false });
  assert.equal(processor.resolveError(), '');
});

test('channel-manager pi send rejects a space-padded flag-like resume ID before spawning', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-invalid-resume-'));
  try {
    const started = join(dir, 'spawned');
    const fakePi = writeFakePiCli(dir, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(started)}, '');
console.log(JSON.stringify({ type: 'session', id: 'fresh-session' }));
`);
    const result = spawnSync(process.execPath, [CHANNEL_MANAGER_PATH, 'pi', 'send'], {
      env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
      input: JSON.stringify({ message: 'hi', sessionId: '  -saved  ', cwd: dir }),
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(started), false);
    assert.doesNotMatch(result.stdout, /^\[SESSION_ID\]/m);
    assert.match(result.stdout, /^\[SEND_ERROR\] {"error":"Cannot resume the conversation because the session ID is invalid\."}$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager pi send reports in-protocol cancellation or an unfinished retry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-protocol-outcome-'));
  try {
    for (const cancelled of [true, false]) {
      const fakePi = writeFakePiCli(dir, `
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } }));
console.log(JSON.stringify({ type: 'auto_retry_start', attempt: 1 }));
console.log(JSON.stringify({ type: 'message_start', message: { role: 'assistant', stopReason: 'pending' } }));
console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'First half' } }));
if (${cancelled}) {
  console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', stopReason: 'aborted' } }));
  console.log(JSON.stringify({ type: 'agent_settled', aborted: true }));
}
`);
      const result = spawnSync(process.execPath, [CHANNEL_MANAGER_PATH, 'pi', 'send'], {
        env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
        input: JSON.stringify({ message: 'hi', cwd: dir }),
        encoding: 'utf8',
      });
      assert.equal(result.status, cancelled ? 130 : 0, result.stderr);
      const output = result.stdout.split(/\r?\n/);
      assert.ok(output.includes('[CONTENT_DELTA] "First half"'));
      const streamEnd = output.indexOf('[STREAM_END]');
      assert.ok(streamEnd >= 0);
      const errors = output.filter((line) => line.startsWith('[SEND_ERROR]'));
      if (cancelled) {
        assert.deepEqual(errors, []);
        assert.ok(output.indexOf('[SEND_CANCELLED]') >= 0 && output.indexOf('[SEND_CANCELLED]') < streamEnd);
      } else {
        assert.ok(!output.includes('[SEND_CANCELLED]'));
        assert.equal(errors.length, 1);
        assert.ok(output.indexOf(errors[0]) < streamEnd);
        assert.deepEqual(JSON.parse(errors[0].slice('[SEND_ERROR]'.length)), {
          error: 'PI response stream ended before the retry completed',
        });
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('sendMessage emits [SEND_ERROR] exactly once before [STREAM_END] when pi exits 0 with error events', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-err-test-'));
  try {
    const fakePi = writeFakePiCli(
      dir,
      `console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-err-01' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'TLS verification failed' }
}));
console.log(JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }));
console.log(JSON.stringify({ type: 'auto_retry_end', success: false, attempt: 3, finalError: 'TLS verification failed' }));
console.log(JSON.stringify({ type: 'agent_settled', aborted: false }));
process.exit(0);
`,
    );

    const serviceUrl = new URL('./message-service.js', import.meta.url).href;
    const res = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { sendMessage } from ${JSON.stringify(serviceUrl)}; await sendMessage('hi', '', ${JSON.stringify(dir)}, 'test/model', 'high', []);`,
      ],
      {
        env: { ...process.env, PI_BIN: fakePi },
        encoding: 'utf8',
      },
    );

    assert.equal(res.status, 0, res.stderr);
    const outLines = res.stdout.split(/\r?\n/).filter(Boolean);
    const errLines = outLines.filter((l) => l.startsWith('[SEND_ERROR]'));
    assert.equal(errLines.length, 1, `expected exactly one [SEND_ERROR] in stdout:\n${res.stdout}`);
    const errIdx = outLines.indexOf(errLines[0]);
    const streamEndIdx = outLines.indexOf('[STREAM_END]');
    assert.ok(streamEndIdx > errIdx, `expected [SEND_ERROR] before [STREAM_END]:\n${res.stdout}`);
    assert.deepEqual(JSON.parse(errLines[0].slice('[SEND_ERROR]'.length).trim()), {
      error: 'TLS verification failed',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager pi send suppresses [SEND_ERROR] and exits 143 when cancelled via SIGTERM during retry backoff', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-cancel-test-'));
  try {
    // Emulate PI catching SIGTERM and exiting 143 during a retry backoff after a transient error.
    const fakePi = writeFakePiCli(
      dir,
      `process.on('SIGTERM', () => process.exit(143));
console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-cancel-01' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }
}));
console.log(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 30000, errorMessage: '529 overloaded' }));
setTimeout(() => process.exit(0), 30000);
`,
    );

    const child = spawn(
      process.execPath,
      [CHANNEL_MANAGER_PATH, 'pi', 'send'],
      {
        env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin.end(JSON.stringify({
      message: 'hi',
      sessionId: '',
      cwd: dir,
      model: 'test/model',
      reasoningEffort: 'high',
    }));

    let stdout = '';
    let sentTerm = false;
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (!sentTerm && stdout.includes('[SESSION_ID] sess-cancel-01')) {
        sentTerm = true;
        // Let the error + auto_retry_start lines flush before cancelling.
        setTimeout(() => child.kill('SIGTERM'), 100);
      }
    });

    const { code, signal } = await new Promise((resolve) => {
      child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });

    assert.equal(sentTerm, true, 'expected child to emit session id before SIGTERM');
    assert.equal(signal, null);
    assert.equal(code, 143, `expected non-zero exit 143 for BaseSDKBridge cancellation check, got ${code}`);
    assert.equal(
      stdout.split(/\r?\n/).some((l) => l.startsWith('[SEND_ERROR]')),
      false,
      `did not expect [SEND_ERROR] on user cancellation:\n${stdout}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager pi send suppresses [SEND_ERROR] and exits 143 if child pi dies from SIGTERM before parent', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-child-sigterm-test-'));
  try {
    // Emulate PlatformUtils killing the child pi process with SIGTERM before channel-manager receives SIGTERM.
    const fakePi = writeFakePiCli(
      dir,
      `console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-child-term' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }
}));
console.log(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 30000, errorMessage: '529 overloaded' }));
setTimeout(() => {}, 10000);
setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50);
`,
    );

    const child = spawn(
      process.execPath,
      [CHANNEL_MANAGER_PATH, 'pi', 'send'],
      {
        env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin.end(JSON.stringify({
      message: 'hi',
      sessionId: '',
      cwd: dir,
      model: 'test/model',
      reasoningEffort: 'high',
    }));

    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    const { code, signal } = await new Promise((resolve) => {
      child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });

    assert.equal(signal, null);
    assert.equal(code, 143, `expected exit 143 when child pi dies from SIGTERM, got ${code}`);
    assert.equal(
      stdout.split(/\r?\n/).some((l) => l.startsWith('[SEND_ERROR]')),
      false,
      `did not expect [SEND_ERROR] when child pi died from SIGTERM:\n${stdout}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager pi send suppresses stale 529 and exits 143 when child catches SIGTERM and calls exit(143) before parent Stop', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-child-exit143-test-'));
  try {
    // Emulate Pi 1.3+ catching SIGTERM and calling process.exit(143) during retry backoff before parent handles Stop.
    const fakePi = writeFakePiCli(
      dir,
      `process.on('SIGTERM', () => process.exit(143));
console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-exit-143' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }
}));
console.log(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 30000, errorMessage: '529 overloaded' }));
setTimeout(() => {}, 10000);
setTimeout(() => process.kill(process.pid, 'SIGTERM'), 50);
`,
    );

    const child = spawn(
      process.execPath,
      [CHANNEL_MANAGER_PATH, 'pi', 'send'],
      {
        env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin.end(JSON.stringify({
      message: 'hi',
      sessionId: '',
      cwd: dir,
      model: 'test/model',
      reasoningEffort: 'high',
    }));

    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    const { code, signal } = await new Promise((resolve) => {
      child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });

    assert.equal(signal, null);
    assert.equal(code, 143, `expected exit 143 when child caught SIGTERM and exited 143, got ${code}`);
    assert.equal(
      stdout.split(/\r?\n/).some((l) => l.startsWith('[SEND_ERROR]')),
      false,
      `did not expect stale 529 [SEND_ERROR] when child exited 143:\n${stdout}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager pi send suppresses stale 529 and exits 129 when child catches SIGHUP (exit 129) right before parent Stop', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-child-exit129-stop-test-'));
  try {
    const fakePi = writeFakePiCli(
      dir,
      `process.on('SIGHUP', () => process.exit(129));
console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-exit-129' }));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }
}));
console.log(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 30000, errorMessage: '529 overloaded' }));
setTimeout(() => {}, 10000);
setTimeout(() => process.kill(process.pid, 'SIGHUP'), 40);
`,
    );

    const child = spawn(
      process.execPath,
      [CHANNEL_MANAGER_PATH, 'pi', 'send'],
      {
        env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin.end(JSON.stringify({
      message: 'hi',
      sessionId: '',
      cwd: dir,
      model: 'test/model',
      reasoningEffort: 'high',
    }));

    let stdout = '';
    let sentParentHup = false;
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      if (!sentParentHup && stdout.includes('[SESSION_ID] sess-exit-129')) {
        sentParentHup = true;
        // Signal bridge 65ms later (after child already exited 129 at 40ms).
        setTimeout(() => {
          try {
            child.kill('SIGHUP');
          } catch {
            // already exited
          }
        }, 65);
      }
    });

    const { code, signal } = await new Promise((resolve) => {
      child.on('close', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
    });

    assert.equal(signal, null);
    assert.equal(code, 129, `expected exit 129 for SIGHUP cancellation, got ${code}`);
    assert.equal(
      stdout.split(/\r?\n/).some((l) => l.startsWith('[SEND_ERROR]')),
      false,
      `did not expect [SEND_ERROR] on SIGHUP cancellation:\n${stdout}`,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('channel-manager pi send emits [SEND_ERROR] when child dies from unexpected SIGHUP without user cancellation', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pi-unexpected-sighup-test-'));
  try {
    const fakePi = writeFakePiCli(
      dir,
      `console.log(JSON.stringify({ type: 'session', version: 3, id: 'sess-hup-err' }));
console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial' }
}));
setTimeout(() => process.kill(process.pid, 'SIGHUP'), 40);
`,
    );

    const child = spawn(
      process.execPath,
      [CHANNEL_MANAGER_PATH, 'pi', 'send'],
      {
        env: { ...process.env, PI_BIN: fakePi, PI_USE_STDIN: 'true' },
        stdio: ['pipe', 'pipe', 'pipe'],
      },
    );
    child.stdin.end(JSON.stringify({
      message: 'hi',
      sessionId: '',
      cwd: dir,
      model: 'test/model',
      reasoningEffort: 'high',
    }));

    let stdout = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });

    const { code } = await new Promise((resolve) => {
      child.on('close', (exitCode) => resolve({ code: exitCode }));
    });

    assert.equal(code, 0);
    const errLines = stdout.split(/\r?\n/).filter((l) => l.startsWith('[SEND_ERROR]'));
    assert.equal(errLines.length, 1, `expected [SEND_ERROR] on unexpected SIGHUP:\n${stdout}`);
    assert.match(errLines[0], /SIGHUP/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
