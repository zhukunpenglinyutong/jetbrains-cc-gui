import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cwd = mkdtempSync(join(tmpdir(), 'devin-channel-'));
after(() => rmSync(cwd, { recursive: true, force: true }));
const transcript = join(cwd, 'requests.jsonl');
const script = join(cwd, 'fake.mjs');
writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
for await (const line of createInterface({ input: process.stdin })) {
  appendFileSync(process.env.TRANSCRIPT, line + '\\n');
  const { id, method, params } = JSON.parse(line);
  const mode = { id: 'mode', currentValue: params.value || 'bypass', options: [{ value: 'plan' }] };
  const result = method === 'session/list' ? { sessions: [{ sessionId: 'original' }] }
    : { sessionId: 'fresh', configOptions: [mode] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
}
`, { mode: 0o755 });
const bin = process.platform === 'win32' ? join(cwd, 'fake.cmd') : script;
if (bin !== script) writeFileSync(bin, `@echo off\r\nnode "${script}" %*\r\n`);

function run(command, payload, useStdin = true) {
  writeFileSync(transcript, '');
  const env = { ...process.env, DEVIN_BIN: bin, TRANSCRIPT: transcript, DEVIN_USE_STDIN: 'true' };
  if (!useStdin) delete env.DEVIN_USE_STDIN;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL('../channel-manager.js', import.meta.url)), 'devin', command], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    env, cwd, encoding: 'utf8', timeout: 15000,
  });
  assert.ifError(child.error);
  const requests = readFileSync(transcript, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  return { ...child, requests };
}

const followUp = { message: 'continue', sessionId: 'original', cwd, permissionMode: 'plan', model: 'auto' };
const image = {
  fileName: 'dot.png', mediaType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
};

test('lost or invalid input never starts ACP, including mixed attachments', () => {
  for (const [input, flag] of [
    [followUp, false], ['{'], [''], [{ message: 'incomplete' }], [{ ...followUp, sessionId: null }],
    [{ ...followUp, sessionId: '../invalid' }], [{ ...followUp, permissionMode: 'unknown' }],
    [{ ...followUp, message: ' ' }], [{ ...followUp, message: '', attachments: [{ ...image, data: 'bad!' }] }],
    [{ ...followUp, attachments: [image, { fileName: 'info.txt', mediaType: 'text/plain', data: 'YWJj' }] }],
  ]) {
    const { requests, stdout } = run('send', input, flag);
    assert.deepEqual(requests, []);
    assert.match(stdout, /\[SEND_ERROR\]/);
    assert.doesNotMatch(stdout, /\[SESSION_ID\]/);
    if (input.attachments?.length === 2) assert.match(stdout, /info\.txt/);
  }
});

test('a piped follow-up switches Bypass to Plan before prompting the original session', () => {
  const { requests, stdout } = run('send', followUp);
  assert.deepEqual(requests.map(r => r.method), ['initialize', 'session/load', 'session/set_config_option', 'session/prompt']);
  assert.equal(requests[1].params.cwd, cwd);
  assert.equal(requests[2].params.value, 'plan');
  assert.equal(requests[3].params.prompt[0].text, 'continue');
  for (const request of requests.slice(1)) assert.equal(request.params.sessionId, 'original');
  assert.match(stdout, /\[SESSION_ID\] original/);
});

test('image-only text is paired with a real image', () => {
  const { requests } = run('send', { ...followUp, sessionId: '', message: '', attachments: [image] });
  const prompt = requests.find(r => r.method === 'session/prompt').params.prompt;
  assert.match(prompt[0].text, /attached image/);
  assert.deepEqual(prompt[1], { type: 'image', data: image.data, mimeType: image.mediaType });
});

test('history requires stdin and retains the project directory', () => {
  const missing = run('listSessions', { cwd }, false);
  assert.deepEqual(missing.requests, []);
  assert.notEqual(missing.status, 0);
  const { requests, stdout } = run('listSessions', { cwd });
  assert.equal(requests[1].method, 'session/list');
  assert.equal(requests[1].params.cwd, cwd);
  assert.match(stdout, /original/);
});
