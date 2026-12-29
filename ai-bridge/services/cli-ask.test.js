import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLI_ASK_PROVIDERS,
  isCliAskProvider,
  mergeAssistantTextSnapshot,
  askCliProvider,
  extractCliEventErrorMessage,
  buildMiniMaxAskInvocation,
} from './cli-ask.js';

function writeFakeCli(dir, name, scriptBody) {
  const entry = join(dir, `${name}.mjs`);
  writeFileSync(entry, scriptBody, 'utf8');
  if (process.platform === 'win32') {
    const cmd = join(dir, `${name}.cmd`);
    writeFileSync(cmd, `@echo off\r\n"${process.execPath}" "${entry}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(dir, name);
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${entry}" "$@"\n`, 'utf8');
  chmodSync(sh, 0o755);
  return sh;
}

async function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function runBridgeMain(dir, env, { script, args = [], input }) {
  const outputPath = join(dir, 'bridge.log');
  const outputFd = openSync(outputPath, 'w');
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL(script, import.meta.url)), ...args], {
      env: { ...process.env, PI_USE_STDIN: 'true', ...env },
      input: JSON.stringify(input),
      stdio: ['pipe', outputFd, outputFd],
      timeout: 10000,
    });
    assert.ifError(result.error);
    return {
      status: result.status,
      output: readFileSync(outputPath, 'utf8'),
    };
  } finally {
    closeSync(outputFd);
  }
}

const draftCommands = (provider) => [
  { script: './commit-message.js', input: { prompt: 'Generate a draft', provider }, marker: 'COMMIT' },
  {
    script: './prompt-enhancer.js',
    input: {
      prompt: 'Generate a draft',
      promptEnhancerConfig: { provider, effectiveProvider: provider, resolutionSource: 'manual' },
    },
    marker: 'ENHANCED',
  },
];

function piCommands(dir) {
  return [
    { script: '../channel-manager.js', args: ['pi', 'send'], input: { message: 'hi', cwd: dir } },
    ...draftCommands('pi'),
  ];
}

function assertBridgeError(status, output, marker, expectedError) {
  assert.equal(status, marker ? 1 : 0, output);
  const lines = output.split(/\r?\n/);
  const errorMarker = marker ? `[${marker}_ERROR]` : '[SEND_ERROR]';
  const errors = lines.filter((line) => line.startsWith(errorMarker));
  assert.equal(errors.length, 1, output);
  assert.match(JSON.parse(errors[0].slice(errorMarker.length)).error, expectedError);
  if (marker) {
    assert.ok(!lines.some((line) => line.startsWith(`[${marker}]`)), output);
  } else {
    assert.ok(lines.indexOf(errors[0]) < lines.indexOf('[STREAM_END]'), output);
  }
}

test('CLI_ASK_PROVIDERS lists headless CLI providers', () => {
  assert.deepEqual(CLI_ASK_PROVIDERS, ['grok', 'kimi', 'opencode', 'pi', 'omp', 'minimax', 'zcode']);
});

test('isCliAskProvider accepts only supported CLI ids', () => {
  assert.equal(isCliAskProvider('grok'), true);
  assert.equal(isCliAskProvider('kimi'), true);
  assert.equal(isCliAskProvider('opencode'), true);
  assert.equal(isCliAskProvider('pi'), true);
  assert.equal(isCliAskProvider('omp'), true);
  assert.equal(isCliAskProvider('claude'), false);
  assert.equal(isCliAskProvider('codex'), false);
  assert.equal(isCliAskProvider(null), false);
});

test('mergeAssistantTextSnapshot returns delta for growing prefix snapshots', () => {
  assert.equal(mergeAssistantTextSnapshot('', 'Hello'), 'Hello');
  assert.equal(mergeAssistantTextSnapshot('Hello', 'Hello world'), ' world');
  assert.equal(mergeAssistantTextSnapshot('Hello', 'Hello'), null);
  assert.equal(mergeAssistantTextSnapshot('Hello world', 'Hello'), null);
  assert.equal(mergeAssistantTextSnapshot('Hi', 'Hello'), '\nHello');
});

test('askCliProvider rejects unsupported providers', async () => {
  await assert.rejects(
    () => askCliProvider({ provider: 'claude', prompt: 'x' }),
    /Unsupported CLI ask provider/
  );
});

test('askCliProvider returns empty string for empty prompt without spawning', async () => {
  const result = await askCliProvider({ provider: 'grok', prompt: '   ' });
  assert.equal(result, '');
});

test('extractCliEventErrorMessage reads OpenCode nested error.data.message', () => {
  const message = extractCliEventErrorMessage({
    type: 'error',
    error: {
      name: 'UnknownError',
      data: { message: 'Model not found: xaio/XAIO-C-4-5-Sonnet.' },
    },
  });
  assert.equal(message, 'Model not found: xaio/XAIO-C-4-5-Sonnet.');
});

test('extractCliEventErrorMessage prefers error.message over nested data', () => {
  const message = extractCliEventErrorMessage({
    type: 'error',
    error: {
      message: 'Top-level error',
      data: { message: 'Nested error' },
    },
  });
  assert.equal(message, 'Top-level error');
});

test('extractCliEventErrorMessage falls back to error.name', () => {
  const message = extractCliEventErrorMessage({
    type: 'error',
    error: { name: 'ProviderModelNotFoundError' },
  });
  assert.equal(message, 'ProviderModelNotFoundError');
});

test('extractCliEventErrorMessage returns null for empty events', () => {
  assert.equal(extractCliEventErrorMessage(null), null);
  assert.equal(extractCliEventErrorMessage({}), null);
  assert.equal(extractCliEventErrorMessage({ type: 'error', error: {} }), null);
});

test('MiniMax ask pipes the prompt on stdin on Windows, where cmd.exe cuts argv at a newline', () => {
  const prompt = 'Write a commit message\n\ndiff --git a/x b/x';
  const windows = buildMiniMaxAskInvocation(prompt, { workCwd: '/w' }, 'win32');
  assert.equal(windows.stdinData, prompt);
  assert.deepEqual(windows.args.slice(-4), ['--input', '-', '--input-format', 'text']);
  assert.equal(windows.args.includes(prompt), false);
  const posix = buildMiniMaxAskInvocation(prompt, { workCwd: '/w' }, 'darwin');
  assert.equal(posix.stdinData, undefined);
  assert.equal(posix.args.at(-1), prompt);
});

test('askCliProvider(pi) rejects with structured provider error when pi exits 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-err-'));
  try {
    const fakePi = writeFakeCli(
      dir,
      'fake-pi',
      `console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'TLS certificate error' }
}));
console.log(JSON.stringify({ type: 'auto_retry_end', success: false, attempt: 3, finalError: 'TLS certificate error' }));
process.exit(0);
`,
    );
    await withEnv({ PI_BIN: fakePi }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'pi', prompt: 'enhance this', cwd: dir }),
        /TLS certificate error/,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askCliProvider(pi) rejects instead of returning truncated text when stream fails mid-response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-partial-'));
  try {
    const fakePi = writeFakeCli(
      dir,
      'fake-pi',
      `console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial ' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Stream aborted by upstream' }
}));
process.exit(0);
`,
    );
    await withEnv({ PI_BIN: fakePi }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'pi', prompt: 'enhance this', cwd: dir }),
        /Stream aborted by upstream/,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askCliProvider(pi) discards failed attempt partial text on auto_retry_start and returns retried answer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-retry-'));
  try {
    const fakePi = writeFakeCli(
      dir,
      'fake-pi',
      `console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Stale prefix ' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '529 overloaded' }
}));
console.log(JSON.stringify({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, errorMessage: '529 overloaded' }));
console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Clean retry answer' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Clean retry answer' }], stopReason: 'stop' }
}));
console.log(JSON.stringify({ type: 'auto_retry_end', success: true, attempt: 1 }));
process.exit(0);
`,
    );
    await withEnv({ PI_BIN: fakePi }, async () => {
      const answer = await askCliProvider({ provider: 'pi', prompt: 'enhance this', cwd: dir });
      assert.equal(answer, 'Clean retry answer');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askCliProvider(pi) discards truncated length-stop text on compaction_end(willRetry=true)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-compact-retry-'));
  try {
    const fakePi = writeFakeCli(
      dir,
      'fake-pi',
      `console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Truncated draft ' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Truncated draft ' }], stopReason: 'length' }
}));
console.log(JSON.stringify({
  type: 'compaction_end',
  reason: 'overflow',
  aborted: false,
  willRetry: true,
  result: { summary: 'compacted' }
}));
console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Fresh complete answer' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Fresh complete answer' }], stopReason: 'stop' }
}));
process.exit(0);
`,
    );
    await withEnv({ PI_BIN: fakePi }, async () => {
      const answer = await askCliProvider({ provider: 'pi', prompt: 'enhance this', cwd: dir });
      assert.equal(answer, 'Fresh complete answer');
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi drafts preserve completed turns and discard only the superseded attempt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-checkpoint-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const delta = text => ({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: text } });
  const end = stopReason => ({ type: 'message_end', message: { role: 'assistant', stopReason } });
  const turn = { type: 'turn_start' };
  const retry = { type: 'auto_retry_start' };
  const cases = [
    [turn, end('error'), retry, turn],
    [delta('failed'), end('error'), retry, delta('second attempt'), end('error'), retry],
    [turn, delta('cut'), end('length'), { type: 'compaction_end', willRetry: true }],
    [turn, delta('stale'), end('error'), { type: 'agent_start' }, turn],
    [turn, delta('interrupted'), end('aborted'), { type: 'agent_start' }, turn],
  ];
  for (const events of cases) {
    const trace = [
      turn, delta('Heading'), end('toolUse'),
      { type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read' },
      { type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read', result: {} },
      ...events, delta(' Body.'), end('stop'), { type: 'agent_settled', aborted: false },
    ];
    const bin = writeFakeCli(dir, 'fake-pi', 'for (const event of ' + JSON.stringify(trace)
      + ') console.log(JSON.stringify(event));');
    for (const command of draftCommands('pi')) {
      const { status, output } = runBridgeMain(dir, { PI_BIN: bin }, command);
      assert.equal(status, 0, output);
      assert.ok(output.split(/\r?\n/).includes('[' + command.marker + ']Heading Body.'), output);
    }
  }
});

test('OMP draft collection recognizes a completed yield without Pi-specific settlement events', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-omp-yield-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const assistant = { role: 'assistant', stopReason: 'toolUse' };
  const tool = { toolCallId: 'yield-1', toolName: 'yield' };
  const trace = [
    { type: 'turn_start' },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Complete answer.' } },
    { type: 'message_end', message: assistant },
    { type: 'tool_execution_start', ...tool },
    { type: 'tool_execution_end', ...tool, isError: false, result: { details: { status: 'success', type: 'result' } } },
    { type: 'turn_end', message: assistant },
    { type: 'agent_end', messages: [assistant] },
  ];
  const bin = writeFakeCli(dir, 'fake-omp', 'for (const event of ' + JSON.stringify(trace)
    + ') console.log(JSON.stringify(event));');
  await withEnv({ OMP_BIN: bin }, async () => {
    assert.equal(await askCliProvider({ provider: 'omp', prompt: 'draft', cwd: dir }), 'Complete answer.');
  });
});

test('askCliProvider(omp) surfaces structured provider error when omp exits 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-omp-err-'));
  try {
    const fakeOmp = writeFakeCli(
      dir,
      'fake-omp',
      `console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: '401 Unauthorized' }
}));
process.exit(0);
`,
    );
    await withEnv({ OMP_BIN: fakeOmp }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'omp', prompt: 'commit msg', cwd: dir }),
        /401 Unauthorized/,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askCliProvider(pi/omp) rejects partial output when child dies from unexpected SIGHUP or SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-signal-'));
  try {
    const scriptFor = (signal) => `console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Partial' }
}));
setTimeout(() => process.kill(process.pid, '${signal}'), 30);
`;
    const fakePiHup = writeFakeCli(dir, 'fake-pi-hup', scriptFor('SIGHUP'));
    const fakeOmpHup = writeFakeCli(dir, 'fake-omp-hup', scriptFor('SIGHUP'));
    const fakePiTerm = writeFakeCli(dir, 'fake-pi-term', scriptFor('SIGTERM'));

    await withEnv({ PI_BIN: fakePiHup }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'pi', prompt: 'enhance', cwd: dir }),
        /SIGHUP/,
      );
    });
    await withEnv({ OMP_BIN: fakeOmpHup }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'omp', prompt: 'enhance', cwd: dir }),
        /SIGHUP/,
      );
    });
    await withEnv({ PI_BIN: fakePiTerm }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'pi', prompt: 'enhance', cwd: dir }),
        /SIGTERM/,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('shared draft commands isolate diagnostics without a trailing newline', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-merged-errors-'));
  const providers = [
    ['kimi', 'KIMI_BIN', { role: 'assistant', content: 'Partial answer' }],
    ['opencode', 'OPENCODE_BIN', { type: 'text', text: 'Partial answer' }],
    ['minimax', 'MINIMAX_BIN', { type: 'delta', content: 'Partial answer' }],
  ];
  try {
    for (const [provider, binKey, partial] of providers) {
      const bin = writeFakeCli(dir, `fake-${provider}`, `
console.log(JSON.stringify(${JSON.stringify(partial)}));
process.stderr.write('Bad credentials');
process.exitCode = 1;
`);
      for (const command of draftCommands(provider)) {
        const { status, output } = runBridgeMain(dir, { [binKey]: bin }, command);
        assert.match(output, /^\[CONTENT_DELTA\] "Partial answer"$/m);
        assert.match(output, /^\[CLI_STDERR\] \S+ "Bad credentials"$/m);
        assertBridgeError(status, output, command.marker, /Bad credentials/);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi chat and drafts keep ambiguous retry stderr separate in both write orders on exits 0 and 1', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-final-err-'));
  const retry = [
    { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } },
    { type: 'auto_retry_start', attempt: 1, errorMessage: '529 overloaded' },
  ];
  const finalFailure = { type: 'message_end', message: { role: 'assistant', stopReason: 'error' } };
  try {
    for (const exitCode of [0, 1]) {
      for (const stderrFirst of [true, false]) {
        const bin = writeFakeCli(dir, 'fake-pi-retry', `
process.stderr.write('529 overloaded\\n');
for (const event of ${JSON.stringify(retry)}) console.log(JSON.stringify(event));
if (${stderrFirst}) process.stderr.write('Bad credentials\\nDiagnostic details');
console.log(JSON.stringify(${JSON.stringify(finalFailure)}));
if (!${stderrFirst}) process.stderr.write('Bad credentials\\nDiagnostic details');
process.exitCode = ${exitCode};
`);
        for (const command of piCommands(dir)) {
          const { status, output } = runBridgeMain(dir, { PI_BIN: bin }, command);
          const diagnostics = output.split(/\r?\n/)
            .filter((line) => line.startsWith('[CLI_STDERR] PI '))
            .map((line) => JSON.parse(line.slice('[CLI_STDERR] PI '.length)))
            .join('');
          assert.equal(diagnostics, '529 overloaded\nBad credentials\nDiagnostic details', output);
          assertBridgeError(status, output, command.marker, /^PI request failed$/);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi chat and drafts await the final assistant response after retry and tool use', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-tool-followup-'));
  const startup = [
    { type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage: '529 overloaded' } },
    { type: 'auto_retry_start', attempt: 1 },
    { type: 'message_start', message: { role: 'assistant', stopReason: 'pending' } },
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Let me check. ' } },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } },
    { type: 'auto_retry_end', success: true, attempt: 1 },
    { type: 'tool_execution_start', toolName: 'read', toolCallId: 'read-1' },
  ];
  const followup = [
    { type: 'tool_execution_end', toolName: 'read', toolCallId: 'read-1', result: 'file contents' },
    { type: 'message_start', message: { role: 'assistant', stopReason: 'pending' } },
  ];
  const completion = [
    { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Done.' } },
    { type: 'message_end', message: { role: 'assistant', stopReason: 'stop' } },
    { type: 'agent_settled', aborted: false },
  ];
  try {
    for (const events of [startup, [...startup, ...followup], [...startup, ...followup, ...completion]]) {
      const bin = writeFakeCli(dir, 'fake-pi-tool', `
for (const event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));
`);
      for (const command of piCommands(dir)) {
        const { status, output } = runBridgeMain(dir, { PI_BIN: bin }, command);
        assert.match(output, /^\[CONTENT_DELTA\] "Let me check\. "$/m);
        if (events.at(-1).type === 'agent_settled') {
          assert.equal(status, 0, output);
          assert.match(output, /^\[CONTENT_DELTA\] "Done\."$/m);
          const success = command.marker ? `[${command.marker}]Let me check. Done.` : '[STREAM_END]';
          assert.ok(output.split(/\r?\n/).includes(success), output);
          assert.doesNotMatch(output, /^\[(SEND_ERROR|COMMIT_ERROR|ENHANCED_ERROR)\]/m);
        } else {
          assertBridgeError(status, output, command.marker, /^PI response stream ended before the assistant completed$/);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Pi draft commands reject in-protocol cancellation after streaming a partial draft', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-aborted-'));
  try {
    const fakePi = writeFakeCli(dir, 'fake-pi-aborted', `
console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', delta: 'First half' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', stopReason: 'aborted' }
}));
console.log(JSON.stringify({ type: 'agent_settled', aborted: true }));
`);
    for (const command of draftCommands('pi')) {
      const { marker } = command;
      const { status, output } = runBridgeMain(dir, { PI_BIN: fakePi }, command);
      assert.equal(status, 1, output);
      const lines = output.split(/\r?\n/);
      assert.ok(lines.includes('[CONTENT_DELTA] "First half"'), output);
      assert.ok(!lines.some((line) => line.startsWith(`[${marker}]`)), output);
      const errorMarker = `[${marker}_ERROR]`;
      const errorLine = lines.find((line) => line.startsWith(errorMarker));
      assert.ok(errorLine, output);
      assert.deepEqual(JSON.parse(errorLine.slice(errorMarker.length)), {
        error: 'PI request cancelled',
        cancelled: true,
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('askCliProvider(pi) rejects unrecovered stopReason=length instead of returning truncated text', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-ask-pi-length-'));
  try {
    const fakePi = writeFakeCli(
      dir,
      'fake-pi',
      `console.log(JSON.stringify({
  type: 'message_update',
  assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: 'Half-written commit' }
}));
console.log(JSON.stringify({
  type: 'message_end',
  message: { role: 'assistant', content: [{ type: 'text', text: 'Half-written commit' }], stopReason: 'length' }
}));
process.exit(0);
`,
    );
    await withEnv({ PI_BIN: fakePi }, async () => {
      await assert.rejects(
        () => askCliProvider({ provider: 'pi', prompt: 'commit msg', cwd: dir }),
        /truncated.*stopReason=length/i,
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
