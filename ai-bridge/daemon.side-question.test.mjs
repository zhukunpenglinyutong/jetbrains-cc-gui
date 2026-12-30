import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { once } from 'node:events';

const daemonPath = fileURLToPath(new URL('./daemon.js', import.meta.url));
const fakeQueryUrl = new URL('./services/claude/testing/scripted-query.js', import.meta.url).href;

test('daemon answers claude.askSideQuestion while a claude.send turn is still active', { timeout: 15_000 }, async () => {
  const fixtureHome = mkdtempSync(join(tmpdir(), 'cc-gui-daemon-side-question-'));
  const packageDir = join(fixtureHome, '.codemoss/dependencies/claude-sdk/node_modules/@anthropic-ai/claude-agent-sdk');
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(fixtureHome, '.codemoss/config.json'), JSON.stringify({ claude: { current: '__cli_login__', providers: {} } }));
  const docs = { type: 'http', url: 'https://mcp.example.test/mcp' };
  writeFileSync(join(fixtureHome, '.claude.json'), JSON.stringify({ mcpServers: { docs } }));
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ type: 'module', main: 'sdk.mjs', version: '0.3.347' }));
  writeFileSync(join(packageDir, 'sdk.mjs'), `
    import { createScriptedQuery } from ${JSON.stringify(fakeQueryUrl)};
    export function query(args) {
      const query = createScriptedQuery(args);
      query.mcpServerStatus = async () => [{ name: 'docs', status: 'connected', config: ${JSON.stringify(docs)} }];
      query.askSideQuestion = async (question, options) => {
        if (question === 'wait') {
          console.log('[TEST_SIDE_WAITING]');
          return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
        }
        if (question === 'fail') throw new Error('side_question_busy');
        return {
          response: 'answer:' + question + '|history:' + (options?.history?.length ?? 0),
          synthetic: false,
        };
      };
      query.waitForInput().then(input => {
        console.log('[TEST_INPUT_RECEIVED]');
      });
      return query;
    }
  `);

  const child = spawn(process.execPath, [daemonPath], {
    cwd: fixtureHome,
    env: { ...process.env, HOME: fixtureHome, USERPROFILE: fixtureHome },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const messages = [];
  const waiting = new Set();
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    messages.push(message);
    for (const waiter of waiting) {
      if (waiter.predicate(message)) {
        waiting.delete(waiter);
        clearTimeout(waiter.timeout);
        waiter.resolve(message);
      }
    }
  });
  function waitFor(predicate) {
    const found = messages.find(predicate);
    if (found) return Promise.resolve(found);
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve };
      waiter.timeout = setTimeout(() => {
        waiting.delete(waiter);
        reject(new Error(`Daemon response timed out: ${stderr}`));
      }, 5000);
      waiting.add(waiter);
    });
  }
  const write = (request) => child.stdin.write(JSON.stringify(request) + '\n');

  try {
    await waitFor((message) => message.type === 'daemon' && message.event === 'ready');
    write({
      id: 'send',
      method: 'claude.send',
      params: {
        cwd: fixtureHome, sessionId: 'side-session', runtimeSessionEpoch: 'side-epoch',
        message: 'keep working',
      },
    });
    await waitFor((message) => message.id === 'send' && message.line?.includes('[TEST_INPUT_RECEIVED]'));
    assert.equal(messages.some((message) => message.id === 'send' && message.done), false,
      'the main turn should still be streaming');

    write({
      id: 'ask',
      method: 'claude.askSideQuestion',
      params: {
        sessionId: 'side-session', runtimeSessionEpoch: 'side-epoch', cwd: fixtureHome,
        question: 'what is foo?',
        history: [{ question: 'earlier', response: 'answer' }],
      },
    });
    const ask = await waitFor((message) => message.id === 'ask' && message.done);
    assert.equal(ask.success, true);
    assert.deepEqual(ask.result, {
      response: 'answer:what is foo?|history:1',
      synthetic: false,
    });
    assert.equal(messages.some((message) => message.id === 'send' && message.done), false,
      'answering a side question must not finish or disturb the main turn');

    write({ id: 'mcp', method: 'claude.getSessionMcpStatuses', params: { cwd: fixtureHome, projectTrusted: true } });
    const mcp = await waitFor((message) => message.id === 'mcp' && message.done);
    assert.deepEqual(mcp.result, { statuses: [{ name: 'docs', status: 'connected' }] });
    assert.equal(messages.some((message) => message.id === 'send' && message.done), false,
      'reading the MCP state must not wait for the main turn');

    write({
      id: 'waiting', method: 'claude.askSideQuestion',
      params: { sessionId: 'side-session', runtimeSessionEpoch: 'side-epoch', cwd: fixtureHome,
        sideQuestionId: 'panel-1', question: 'wait' },
    });
    await waitFor(message => message.line?.includes('[TEST_SIDE_WAITING]'));
    write({ id: 'cancel', method: 'claude.cancelSideQuestion', params: { sideQuestionId: 'panel-1' } });
    assert.equal((await waitFor(message => message.id === 'waiting' && message.done)).success, false);
    assert.equal((await waitFor(message => message.id === 'cancel' && message.done)).success, true);
    assert.equal(messages.some(message => message.id === 'send' && message.done), false);

    write({
      id: 'ask-fail',
      method: 'claude.askSideQuestion',
      params: { sessionId: 'side-session', runtimeSessionEpoch: 'side-epoch', cwd: fixtureHome, question: 'fail' },
    });
    const askFail = await waitFor((message) => message.id === 'ask-fail' && message.done);
    assert.equal(askFail.success, false);
    assert.match(askFail.error, /side_question_busy/);

    write({
      id: 'ask-stale',
      method: 'claude.askSideQuestion',
      params: { sessionId: 'side-session', runtimeSessionEpoch: 'stale-epoch', cwd: fixtureHome, question: 'stale?' },
    });
    const askStale = await waitFor((message) => message.id === 'ask-stale' && message.done);
    assert.equal(askStale.success, false);
    assert.match(askStale.error, /runtime session changed/);
    assert.equal(messages.some((message) => message.id === 'send' && message.done), false,
      'a rejected side question must not disturb the active main turn');
  } finally {
    child.kill();
    await exited.catch(() => {});
    rmSync(fixtureHome, { recursive: true, force: true });
  }
});
