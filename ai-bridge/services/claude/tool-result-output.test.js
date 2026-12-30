import test from 'node:test';
import assert from 'node:assert/strict';
import { __testing as sender } from './message-sender.js';
import { __testing as persistent } from './persistent-query-service.js';
import { createTurnState } from './stream-event-processor.js';
import { truncateToolResultBlock, truncateToolResultMessage } from './message-output-filter.js';

async function captureOutput(run) {
  const originalLog = console.log;
  const originalWrite = process.stdout.write;
  const lines = [];
  console.log = (...args) => lines.push(args.join(' '));
  process.stdout.write = (chunk, ...args) => {
    if (typeof chunk !== 'string' || !chunk.startsWith('[')) {
      return originalWrite.call(process.stdout, chunk, ...args);
    }
    lines.push(chunk);
    return true;
  };
  try {
    await run();
    return lines;
  } finally {
    console.log = originalLog;
    process.stdout.write = originalWrite;
  }
}

function toolResultMessages() {
  const longText = 'head-' + 'x'.repeat(25000) + '-tail';
  return Array.from({ length: 201 }, (_, index) => ({
    type: 'user',
    uuid: `receipt-${index}`,
    session_id: 'tool-results',
    parent_tool_use_id: null,
    toolUseResult: { stdout: 'native metadata', durationMs: index },
    message: {
      role: 'user',
      content: [
        { type: 'text', text: 'Sibling text survives' },
        {
          type: 'tool_result',
          tool_use_id: `tool-${index}`,
          is_error: index === 0,
          content: index === 0 ? longText : index === 1
            ? [{ type: 'text', text: longText }, { type: 'image', source: { type: 'base64', data: 'image' } }]
            : `result-${index}`,
        },
        { type: 'image', source: { type: 'base64', data: 'sibling image' } },
      ],
    },
  }));
}

for (const streamingEnabled of [false, true]) {
  for (const path of ['single', 'daemon']) {
    test(`${path} ${streamingEnabled ? 'streaming' : 'non-streaming'} delivers 201 tool results once with their envelopes`, async () => {
      const messages = toolResultMessages();
      const originalMessages = structuredClone(messages);
      const lines = await captureOutput(async () => {
        if (path === 'single') {
          const state = createTurnState({ streamingEnabled, requestedSessionId: 'tool-results' });
          for (const msg of messages) sender.processStreamMessage(msg, state, '');
          return;
        }
        const runtime = {
          closed: false,
          activeTurnCount: 0,
          query: { close() {} },
          inputStream: {
            enqueue() {
              for (const msg of messages) runtime.turnSink.push(msg);
              runtime.turnSink.push({ type: 'result', is_error: false });
            },
            done() {},
          },
        };
        await persistent.executeTurn(runtime, {
          streamingEnabled,
          requestedSessionId: null,
          runtimeSessionEpoch: null,
          options: { cwd: '/tmp' },
          permissionMode: 'default',
          userMessage: { type: 'user', message: { role: 'user', content: 'Run tools' } },
        });
      });

      assert.equal(lines.filter(line => line.startsWith('[TOOL_RESULT]')).length, 0);
      const emitted = lines.filter(line => line.startsWith('[MESSAGE] '))
        .map(line => JSON.parse(line.slice('[MESSAGE] '.length)))
        .filter(msg => msg.type === 'user');
      assert.equal(emitted.length, 201, 'Java must receive one user row per tool result');
      assert.deepEqual(emitted, messages.map(msg => ({
        ...msg,
        message: {
          ...msg.message,
          content: msg.message.content.map(block => block.type === 'tool_result' ? truncateToolResultBlock(block) : block),
        },
      })));
      assert.equal(emitted[0].message.content[1].content.length, 20000);
      assert.equal(emitted[1].message.content[1].content[0].text.length, 20000);
      const marker = '\n...\n(truncated, original length: 25010 chars)\n...\n';
      const receipt = emitted[0].message.content[1].content;
      assert.equal(receipt.indexOf(marker), Math.floor((20000 - marker.length) * 2 / 3));
      assert.ok(receipt.startsWith('head-') && receipt.endsWith('-tail'));
      assert.equal(emitted[1].message.content[1].content[0].text, receipt);
      assert.deepEqual(messages, originalMessages, 'output filtering must not mutate SDK messages');
    });
  }
}

test('tool result truncation preserves top-level content and unchanged message identities', () => {
  const short = { type: 'user', content: [{ type: 'tool_result', content: 'ok' }] };
  const long = { ...short, uuid: 'receipt', content: [{ type: 'tool_result', content: 'x'.repeat(25000) }] };
  assert.equal(truncateToolResultMessage(short), short);
  assert.deepEqual(truncateToolResultMessage(long), { ...long, content: [truncateToolResultBlock(long.content[0])] });
  assert.equal(long.content[0].content.length, 25000);
});
