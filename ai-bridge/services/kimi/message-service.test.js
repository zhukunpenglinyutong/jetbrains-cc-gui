import test from 'node:test';
import assert from 'node:assert/strict';
import { createKimiLineHandler } from './message-service.js';

test('Kimi preserves mixed text, deduplicates growing snapshots and propagates failure', (t) => {
  const messages = [];
  const deltas = [];
  t.mock.method(console, 'log', line => messages.push(JSON.parse(line.slice(10)).message.content[0]));
  t.mock.method(process.stdout, 'write', line => {
    deltas.push(line);
    return true;
  });
  const handle = createKimiLineHandler();
  const anonymous = { name: 'Shell', arguments: { command: 'pwd' } };
  const call = { id: 'read', name: 'ReadFile', arguments: { path: 'a.vue' } };
  for (const args of [[anonymous], [anonymous, anonymous, call]]) {
    handle(JSON.stringify({ role: 'assistant', content: 'Inspect files', tool_calls: args }));
  }
  handle(JSON.stringify({ role: 'tool', tool_call_id: 'read', content: 'not found', is_error: true }));
  assert.equal(deltas.join(''), '[CONTENT_DELTA] "Inspect files"\n');
  assert.equal(messages.length, 4);
  assert.notEqual(messages[0].id, messages[1].id);
  assert.equal(messages[3].tool_use_id, messages[2].id);
  assert.equal(messages[3].is_error, true);
});
