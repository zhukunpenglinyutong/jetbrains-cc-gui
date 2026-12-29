/**
 * Unit & mock-ACP integration tests for `agy-acp-client.js` and
 * `persistent-agy-service.js`.
 *
 * Uses a real Node child process implementing the live-verified `agy acp`
 * JSON-RPC 2.0 wire protocol (initialize, session/new, session/load with
 * history replay, session/set_model, session/set_mode, session/prompt,
 * session/request_permission, session/cancel, session/close) — no network or
 * real `agy` binary required.
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resetSqliteCache } from './conversation-snapshot.js';
import {
  AgyAcpClient,
  buildAgyPromptBlocks,
  extractAgyPermissionInfo,
  mapAgyAcpUsage,
  resolveAgyAcpModeSpec,
  resolveAgyPermissionDecision,
} from './agy-acp-client.js';
import {
  extractStepToolResultText,
  readStoredToolResultText,
  readTurnStoredSnapshot,
  sendMessage as sendPrintMessage,
} from './message-service.js';
import {
  cleanupStaleRuntimes,
  createAgyAcpTurnHandler,
  extractAcpToolOutput,
  getRuntimeSnapshot,
  makeRuntimeKey,
  sendMessagePersistent,
  setPermissionModePersistent,
  shutdownPersistentRuntimes,
} from './persistent-agy-service.js';

const FIRST_SESSION = '11111111-1111-4111-8111-111111111111';
const SECOND_SESSION = '22222222-2222-4222-8222-222222222222';

const FAKE_ACP_SERVER_BODY = `
import readline from 'node:readline';

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('1.5.25');
  process.exit(0);
}
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

let activeSessionId = '';
let currentMode = 'default';
let currentModel = 'gemini-4-neon-high';
let pendingPermResolve = null;
let turnCounter = 0;

rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }

  // Response to our server-initiated permission request
  if (msg.id != null && !msg.method && pendingPermResolve) {
    const fn = pendingPermResolve;
    pendingPermResolve = null;
    fn(msg.result);
    return;
  }

  // Notification: session/cancel
  if (msg.method === 'session/cancel') {
    if (pendingPermResolve) {
      const fn = pendingPermResolve;
      pendingPermResolve = null;
      fn({ outcome: { outcome: 'cancelled' } });
    }
    return;
  }

  if (msg.method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        agentInfo: { name: 'Fake Antigravity ACP Server', version: '1.5.24', pid: process.pid, argv },
      },
    });
    return;
  }

  if (msg.method === 'session/new') {
    activeSessionId = '11111111-1111-4111-8111-111111111111';
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId: currentModel, availableModels: [] },
        modes: { currentModeId: currentMode, availableModes: [] },
      },
    });
    return;
  }

  if (msg.method === 'session/load') {
    activeSessionId = msg.params.sessionId;
    // Mirror real agy acp: replay historical messages BEFORE resolving session/load!
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'REPLAYED_OLD_HISTORY' } },
      },
    });
    send({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: activeSessionId,
        models: { currentModelId: currentModel, availableModels: [] },
        modes: { currentModeId: currentMode, availableModes: [] },
      },
    });
    return;
  }

  if (msg.method === 'session/set_model') {
    currentModel = msg.params.modelId;
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/set_mode') {
    currentMode = msg.params.modeId;
    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: currentMode },
      },
    });
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/close') {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
    return;
  }

  if (msg.method === 'session/prompt') {
    turnCounter += 1;
    const text = (msg.params?.prompt || []).find((b) => b.type === 'text')?.text || '';
    const sessionId = msg.params.sessionId;

    send({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking-step-' + turnCounter } },
      },
    });

    const finishPrompt = (reply) => {
      send({
        jsonrpc: '2.0',
        method: 'session/update',
        params: {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } },
        },
      });
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          stopReason: 'end_turn',
          usage: { inputTokens: 120, outputTokens: 30, cachedReadTokens: 10, cachedWriteTokens: 0, thoughtTokens: 15 },
        },
      });
    };

    if (text.includes('NEED_PERMISSION')) {
      const toolCall = {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_perm_' + turnCounter,
        name: 'run_command',
        args: { CommandLine: 'echo hello', toolSummary: 'Run echo' },
        rawInput: { CommandLine: 'echo hello', toolSummary: 'Run echo' },
        status: 'in_progress',
        kind: 'execute',
        title: 'echo hello',
      };
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: toolCall } });
      pendingPermResolve = (permResult) => {
        const selected = permResult?.outcome?.optionId || '';
        const allowed = selected === 'allow';
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId,
            update: {
              ...toolCall,
              sessionUpdate: 'tool_call_update',
              status: allowed ? 'completed' : 'failed',
              rawOutput: allowed ? 'hello\\n' : 'permission denied by user',
            },
          },
        });
        finishPrompt('pid=' + process.pid + ' mode=' + currentMode + ' model=' + currentModel + ' perm=' + (allowed ? 'ALLOW' : 'DENY'));
      };
      send({
        jsonrpc: '2.0',
        id: 'perm-' + turnCounter,
        method: 'session/request_permission',
        params: {
          sessionId,
          toolCall,
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
      return;
    }

    finishPrompt('pid=' + process.pid + ' mode=' + currentMode + ' model=' + currentModel + ' turn=' + turnCounter);
  }
});
`;

const TMP_DIR = mkdtempSync(join(tmpdir(), 'agy-acp-test-'));
function writeFakeAgy(name, source) {
  const scriptPath = join(TMP_DIR, name + '.mjs');
  writeFileSync(scriptPath, source, 'utf8');
  // Node 22.12 needs the SQLite flag in the print fixture's own process.
  if (process.platform === 'win32') {
    const cmd = join(TMP_DIR, name + '.cmd');
    writeFileSync(cmd, `@echo off\r\nnode --experimental-sqlite "${scriptPath}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(TMP_DIR, name);
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" --experimental-sqlite "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(sh, 0o755);
  return sh;
}

const FAKE_BIN = writeFakeAgy('fake-agy', FAKE_ACP_SERVER_BODY);

after(async () => {
  await shutdownPersistentRuntimes().catch(() => {});
  try {
    rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    // best effort
  }
});

test('resolveAgyAcpModeSpec maps unified modes and independent sandbox toggle to spawn posture and ACP modeId', () => {
  assert.deepEqual(resolveAgyAcpModeSpec('default'), { posture: 'standard', spawnArgs: [], acpModeId: 'default' });
  assert.deepEqual(resolveAgyAcpModeSpec('plan'), { posture: 'standard', spawnArgs: [], acpModeId: 'plan' });
  assert.deepEqual(resolveAgyAcpModeSpec('acceptEdits'), { posture: 'standard', spawnArgs: [], acpModeId: 'accept-edits' });
  assert.deepEqual(resolveAgyAcpModeSpec('auto'), { posture: 'standard', spawnArgs: [], acpModeId: 'auto' });
  assert.deepEqual(resolveAgyAcpModeSpec('sandbox'), { posture: 'sandbox', spawnArgs: ['--sandbox'], acpModeId: 'default' });
  assert.deepEqual(resolveAgyAcpModeSpec('bypassPermissions'), {
    posture: 'bypass',
    spawnArgs: ['--dangerously-skip-permissions'],
    acpModeId: null,
  });
  // Orthogonal sandbox toggle combines cleanly with any permission mode.
  assert.deepEqual(resolveAgyAcpModeSpec('auto', { sandbox: true }), {
    posture: 'sandbox',
    spawnArgs: ['--sandbox'],
    acpModeId: 'auto',
  });
  assert.deepEqual(resolveAgyAcpModeSpec('plan', { sandbox: true }), {
    posture: 'sandbox',
    spawnArgs: ['--sandbox'],
    acpModeId: 'plan',
  });
  assert.deepEqual(resolveAgyAcpModeSpec('bypassPermissions', { sandbox: true }), {
    posture: 'bypass+sandbox',
    spawnArgs: ['--dangerously-skip-permissions', '--sandbox'],
    acpModeId: null,
  });
});

test('extractAgyPermissionInfo normalizes native agy PascalCase fields for PermissionDialog', () => {
  const cmdInfo = extractAgyPermissionInfo({
    sessionId: 's1',
    toolCall: {
      toolCallId: 'call_1',
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'git status', Cwd: '/repo' },
    },
    options: [
      { optionId: 'allow', kind: 'allow_once' },
      { optionId: 'deny', kind: 'reject_once' },
    ],
  });
  assert.equal(cmdInfo.toolName, 'Bash');
  assert.equal(cmdInfo.nativeName, 'run_command');
  assert.equal(cmdInfo.inputs.command, 'git status');
  assert.equal(cmdInfo.inputs.cwd, '/repo');

  const editInfo = extractAgyPermissionInfo({
    toolCall: {
      toolCallId: 'call_2',
      name: 'edit_file',
      rawInput: { Path: '/repo/a.php', Target: 'old', Replacement: 'new' },
    },
  });
  assert.equal(editInfo.toolName, 'Edit');
  assert.equal(editInfo.inputs.file_path, '/repo/a.php');
  assert.equal(editInfo.inputs.old_string, 'old');
  assert.equal(editInfo.inputs.new_string, 'new');
});

test('Gemini file approval inputs preserve replace-all and append semantics', () => {
  for (const enabled of [true, false]) {
    const edit = extractAgyPermissionInfo({
      toolCall: { name: 'edit_file', rawInput: { Target: 'A', Replacement: 'B', AllowMultiple: enabled } },
    });
    assert.equal(edit.inputs.replace_all, enabled);
    const write = extractAgyPermissionInfo({
      toolCall: { name: 'write_file', rawInput: { Content: 'C', Append: enabled } },
    });
    assert.equal(write.inputs.content, 'C');
    assert.equal(write.inputs.append, enabled);
  }
});

test('resolveAgyPermissionDecision routes to user dialog and selects matching ACP optionId', async () => {
  const reqParams = {
    toolCall: {
      toolCallId: 'c1',
      name: 'run_command',
      kind: 'execute',
      rawInput: { CommandLine: 'ls -la' },
    },
    options: [
      { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
      { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
    ],
  };

  let capturedTool = '';
  const approved = await resolveAgyPermissionDecision(reqParams, 'default', {
    requestPermission: async (toolName, inputs) => {
      capturedTool = `${toolName}:${inputs.command}`;
      return true;
    },
  });
  assert.equal(capturedTool, 'Bash:ls -la');
  assert.equal(approved.allowed, true);
  assert.deepEqual(approved.response, { outcome: { outcome: 'selected', optionId: 'allow' } });

  const denied = await resolveAgyPermissionDecision(reqParams, 'default', {
    requestPermission: async () => false,
  });
  assert.equal(denied.allowed, false);
  assert.deepEqual(denied.response, { outcome: { outcome: 'selected', optionId: 'deny' } });

  const bypassed = await resolveAgyPermissionDecision(reqParams, 'bypassPermissions');
  assert.equal(bypassed.allowed, true);
  assert.equal(bypassed.source, 'bypass');
});

test('interactive and bypass approvals are limited to the current request', async () => {
  for (const mode of ['default', 'bypassPermissions']) {
    const requestPermission = async () => true;
    const always = { optionId: 'allow', kind: 'allow_always' };
    const once = { option_id: 'this-call', kind: 'allow-once' };
    const decision = await resolveAgyPermissionDecision({ options: [always, once] }, mode, { requestPermission });
    assert.equal(decision.optionId, 'this-call');
    assert.equal(decision.allowed, true);
    for (const options of [[always], [{ optionId: 'allow_once', kind: 'allow_always' }], []]) {
      const cancelled = await resolveAgyPermissionDecision({ options }, mode, { requestPermission });
      assert.equal(cancelled.allowed, false);
      assert.deepEqual(cancelled.response, { outcome: { outcome: 'cancelled' } });
    }
  }
});

test('a denial does not select a persistent rejection', async () => {
  const options = [{ optionId: 'allow_once' }, { optionId: 'deny', kind: 'reject_always' }];
  const decision = await resolveAgyPermissionDecision({ options }, 'default', { requestPermission: async () => false });
  assert.deepEqual(decision.response, { outcome: { outcome: 'cancelled' } });
});

test('mapAgyAcpUsage converts camelCase ACP usage to canonical [USAGE] fields', () => {
  assert.deepEqual(
    mapAgyAcpUsage({
      inputTokens: 100,
      outputTokens: 25,
      cachedReadTokens: 40,
      cachedWriteTokens: 5,
      thoughtTokens: 12,
    }),
    {
      input_tokens: 100,
      output_tokens: 25,
      cache_creation_input_tokens: 5,
      cache_read_input_tokens: 40,
      thinking_tokens: 12,
    },
  );
  assert.equal(mapAgyAcpUsage({ inputTokens: 0, outputTokens: 0, thoughtTokens: 10 }), null);
});

test('buildAgyPromptBlocks converts base64 images to native ACP image blocks', () => {
  const blocks = buildAgyPromptBlocks('inspect this', [
    { fileName: 'shot.png', mediaType: 'image/png', data: 'aGVsbG8=' },
    { path: '/tmp/existing.png' },
  ]);
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'text');
  assert.match(blocks[0].text, /inspect this/);
  assert.match(blocks[0].text, /\[Image #1: \/tmp\/existing\.png\]/);
  assert.deepEqual(blocks[1], { type: 'image', data: 'aGVsbG8=', mimeType: 'image/png' });
});

test('extractAcpToolOutput handles rawOutput strings, ACP content block arrays, and treats empty content lists or empty objects as missing output', () => {
  assert.equal(extractAcpToolOutput({ rawOutput: 'plain out' }), 'plain out');
  assert.equal(
    extractAcpToolOutput({
      content: [{ type: 'content', content: { type: 'text', text: 'from block' } }],
    }),
    'from block',
  );
  assert.equal(
    extractAcpToolOutput({
      content: [{ type: 'content', content: 'from string content' }],
    }),
    'from string content',
  );
  assert.equal(extractAcpToolOutput({}), '');
  assert.equal(extractAcpToolOutput({ rawOutput: {} }), '');
  assert.equal(extractAcpToolOutput({ result: {} }), '');
  assert.equal(extractAcpToolOutput({ content: [] }), '');
  assert.equal(extractAcpToolOutput({ content: [{ type: 'content', content: { type: 'text', text: '' } }] }), '');
});

test('createAgyAcpTurnHandler emits thinking, text, native tool_use and tool_result markers', () => {
  const events = [];
  const handler = createAgyAcpTurnHandler({
    showThinking: true,
    emitContentDelta: (t) => events.push(['text', t]),
    emitThinkingDelta: (t) => events.push(['think', t]),
    emitToolUse: (u) => events.push(['tool_use', u.id, u.name, u.input]),
    emitToolResult: (r) => events.push(['tool_result', r.toolUseId, r.isError, r.content]),
  });

  handler.handleNotification('session/update', {
    update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'plan' } },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 't1',
      name: 'run_command',
      rawInput: { CommandLine: 'pwd' },
      status: 'in_progress',
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 't1',
      name: 'run_command',
      rawInput: { CommandLine: 'pwd' },
      status: 'completed',
      rawOutput: '/repo',
    },
  });
  handler.handleNotification('session/update', {
    update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
  });

  assert.deepEqual(events, [
    ['think', 'plan'],
    ['tool_use', 't1', 'run_command', { CommandLine: 'pwd' }],
    ['tool_result', 't1', false, '/repo'],
    ['text', 'done'],
  ]);
});

test('reuses the ACP process across turns, handles interactive permission, and suppresses session/load replay', async () => {
  await shutdownPersistentRuntimes();

  const capturedStdout = [];
  const origWrite = process.stdout.write.bind(process.stdout);
  const origLog = console.log;
  process.stdout.write = (chunk, ...rest) => {
    const str = String(chunk);
    if (str.startsWith('[') || str.startsWith('{')) {
      capturedStdout.push(str);
      return true;
    }
    return origWrite(chunk, ...rest);
  };
  console.log = (...args) => {
    const line = args.join(' ');
    if (line.startsWith('[') || line.startsWith('{')) {
      capturedStdout.push(line + '\n');
      return;
    }
    origLog(...args);
  };

  const clientFactory = (opts) => new AgyAcpClient({ ...opts, bin: FAKE_BIN });
  const permPrompts = [];

  try {
    // Turn 1: fresh session with interactive permission request (approved)
    const r1 = await sendMessagePersistent(
      {
        message: 'NEED_PERMISSION run echo',
        cwd: TMP_DIR,
        runtimeSessionEpoch: 'epoch-A',
        permissionMode: 'default',
        model: 'gemini-4-carbon-medium',
        thinking: true,
      },
      {
        clientFactory,
        requestPermission: async (toolName, inputs) => {
          permPrompts.push({ toolName, command: inputs.command });
          return true;
        },
      },
    );
    assert.equal(r1.outcome, 'completed');
    assert.equal(r1.sessionId, '11111111-1111-4111-8111-111111111111');
    assert.deepEqual(permPrompts, [{ toolName: 'Bash', command: 'echo hello' }]);

    const out1 = capturedStdout.join('');
    assert.match(out1, /\[THINKING_DELTA\] "thinking-step-1"/);
    assert.match(out1, /\[CONTENT_DELTA\] "pid=(\d+) mode=default model=gemini-4-carbon-medium perm=ALLOW"/);
    const pid1 = out1.match(/pid=(\d+)/)[1];

    // Turn 2: same epoch + cwd + standard posture -> MUST reuse same PID!
    capturedStdout.length = 0;
    const r2 = await sendMessagePersistent(
      {
        message: 'second turn',
        sessionId: r1.sessionId,
        cwd: TMP_DIR,
        runtimeSessionEpoch: 'epoch-A',
        permissionMode: 'acceptEdits',
        model: 'gemini-4-neon-high',
        thinking: true,
      },
      { clientFactory },
    );
    assert.equal(r2.outcome, 'completed');
    const out2 = capturedStdout.join('');
    assert.match(out2, new RegExp(`pid=${pid1} mode=accept-edits model=gemini-4-neon-high turn=2`));
    assert.equal(getRuntimeSnapshot().runtimeCount, 1);

    // Turn 3: resume a DIFFERENT sessionId -> triggers session/load with replay
    // Replayed text ("REPLAYED_OLD_HISTORY") MUST be suppressed!
    capturedStdout.length = 0;
    const r3 = await sendMessagePersistent(
      {
        message: 'resumed turn',
        sessionId: '22222222-2222-4222-8222-222222222222',
        cwd: TMP_DIR,
        runtimeSessionEpoch: 'epoch-A',
        permissionMode: 'plan',
        model: 'gemini-4-neon-high',
        thinking: false,
      },
      { clientFactory },
    );
    assert.equal(r3.outcome, 'completed');
    const out3 = capturedStdout.join('');
    assert.doesNotMatch(out3, /REPLAYED_OLD_HISTORY/);
    assert.doesNotMatch(out3, /\[THINKING_DELTA\]/);
    assert.match(out3, new RegExp(`pid=${pid1} mode=plan`));

    // Keying check: sandbox posture uses distinct key from standard posture
    assert.notEqual(
      makeRuntimeKey({ runtimeSessionEpoch: 'epoch-A', cwd: TMP_DIR, permissionMode: 'default' }),
      makeRuntimeKey({ runtimeSessionEpoch: 'epoch-A', cwd: TMP_DIR, permissionMode: 'sandbox' }),
    );

    await shutdownPersistentRuntimes();
    assert.equal(getRuntimeSnapshot().runtimeCount, 0);
  } finally {
    process.stdout.write = origWrite;
    console.log = origLog;
    await shutdownPersistentRuntimes();
  }
});

test('ACP session/load binds the requested ID even if the result omits it', async () => {
  const client = new AgyAcpClient({ bin: 'mock-agy' });
  client.initialized = true;
  client.initResult = { agentCapabilities: { loadSession: true } };
  client.activeSessionId = FIRST_SESSION;
  client.currentModeId = 'plan';
  client.currentModelId = 'model-a';
  client.availableModels = [{ modelId: 'model-a' }];
  client.availableModes = [{ id: 'plan' }];
  const requests = [];
  client.request = async (method, params) => {
    requests.push({ method, sessionId: params.sessionId });
    return {};
  };

  assert.equal((await client.ensureSession({ sessionId: SECOND_SESSION })).sessionId, SECOND_SESSION);
  assert.deepEqual(client.availableModels, []);
  assert.deepEqual(client.availableModes, []);
  client._trackSessionStateFromNotification('session/update', {
    sessionId: FIRST_SESSION, update: { sessionUpdate: 'current_mode_update', currentModeId: 'plan' },
  });
  await client.setMode('plan');
  await client.setModel('model-a');
  await client.prompt([]);
  assert.deepEqual(requests, [
    { method: 'session/load', sessionId: SECOND_SESSION },
    { method: 'session/set_mode', sessionId: SECOND_SESSION },
    { method: 'session/set_model', sessionId: SECOND_SESSION },
    { method: 'session/prompt', sessionId: SECOND_SESSION },
  ]);
});

test('ACP session/new cannot reuse a previous session ID when the response omits it', async () => {
  const client = new AgyAcpClient({ bin: 'mock-agy' });
  client.initialized = true;
  client.activeSessionId = FIRST_SESSION;
  client.request = async () => ({});
  await assert.rejects(client.ensureSession(), /did not return a sessionId/);
  assert.equal(client.activeSessionId, '');
});

test('both Gemini transports reject multiline resumes with one error and a failure footer', async t => {
  const lines = [];
  t.mock.method(console, 'log', line => lines.push(line));
  for (const send of [sendPrintMessage, sendMessagePersistent]) {
    lines.length = 0;
    const result = await send({ message: 'next', sessionId: FIRST_SESSION + '\n' });
    assert.equal(result.outcome, 'error');
    assert.equal(lines.filter(line => line.startsWith('[SEND_ERROR]')).length, 1);
    assert.equal(JSON.parse(lines.at(-1)).details.status, 'INVALID_SESSION_ID');
  }
});

test('ACP rejects malformed session IDs before reuse and on session creation', async () => {
  const client = new AgyAcpClient({ bin: 'mock-agy' });
  client.initialized = true;
  client.activeSessionId = FIRST_SESSION;
  client.request = async () => ({ sessionId: SECOND_SESSION + '\n' });
  await assert.rejects(client.ensureSession({ sessionId: FIRST_SESSION + '\r' }), /sessionId/);
  await assert.rejects(client.ensureSession(), /sessionId/);
  assert.equal(client.activeSessionId, '');
  client.initResult = { agentCapabilities: { loadSession: true } };
  await assert.rejects(client.ensureSession({ sessionId: FIRST_SESSION }), /sessionId/);
  assert.equal(client.activeSessionId, '');
});

test('an unsuccessful mode RPC invalidates the cached mode before the next turn', async () => {
  const client = new AgyAcpClient({ bin: 'mock-agy' });
  client.activeSessionId = FIRST_SESSION;
  client.currentModeId = 'plan';
  const modes = [];
  client.request = async (_, { modeId }) => {
    modes.push(modeId);
    if (modeId === 'accept-edits') throw new Error('timed out');
    return {};
  };
  await assert.rejects(client.setMode('accept-edits'), /timed out/);
  await client.setMode('plan');
  assert.deepEqual(modes, ['accept-edits', 'plan']);
});

function stubClient(overrides = {}) {
  return {
    alive: true,
    activeSessionId: FIRST_SESSION,
    onNotification: null,
    initialize: async () => {},
    ensureSession: async () => ({ sessionId: FIRST_SESSION }),
    setMode: async () => {},
    addActivityListener: () => () => {},
    prompt: async () => ({ stopReason: 'end_turn' }),
    close: async () => {},
    ...overrides,
  };
}

test('cancelling during the ACP handshake never sends the cancelled prompt', async () => {
  const controller = new AbortController();
  let finishInitialize;
  let prompts = 0;
  const client = stubClient({
    initialize: () => new Promise((resolve) => { finishInitialize = resolve; }),
    prompt: async () => { prompts += 1; return { stopReason: 'end_turn' }; },
  });
  const sending = sendMessagePersistent({ message: 'test', cwd: TMP_DIR, runtimeSessionEpoch: 'cold-stop' }, {
    clientFactory: () => client,
    signal: controller.signal,
  });
  controller.abort();
  finishInitialize({});

  assert.equal((await sending).outcome, 'cancelled');
  assert.equal(prompts, 0);
});

test('an ACP handshake failure falls back once, and a prompt failure is surfaced once', async () => {
  let printCalls = 0;
  const sendPrint = async (params) => {
    printCalls += 1;
    assert.equal(params.sandbox, true);
    return { outcome: 'completed', sessionId: FIRST_SESSION };
  };
  const params = { message: 'test', cwd: TMP_DIR, runtimeSessionEpoch: 'fallback', geminiSandbox: true };
  const broken = (stage) => stubClient({
    [stage]: async () => { throw new Error(stage + ' failed'); },
  });

  const fallback = await sendMessagePersistent(params, { clientFactory: () => broken('initialize'), sendPrint });
  assert.equal(fallback.outcome, 'completed');
  const failed = await sendMessagePersistent(params, { clientFactory: () => broken('prompt'), sendPrint });
  assert.equal(failed.outcome, 'error');
  assert.equal(printCalls, 1);
});

test('pre-ACP agy still uses the print protocol and emits its session ID', async () => {
  const previousBin = process.env.GEMINI_BIN;
  process.env.GEMINI_BIN = writeFakeAgy('fake-agy-old', `
    if (process.argv.includes('--version')) {
      console.log('1.4.1');
      process.exit(0);
    }
    if (!process.argv.includes('--input-format') || process.argv.includes('acp')) process.exit(2);
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    const sessionId = ${JSON.stringify(SECOND_SESSION)};
    const text = JSON.parse(input).message.content[0].text;
    console.log(JSON.stringify({ event: 'init', conversation_id: sessionId }));
    if (text === 'stop old print') {
      setTimeout(() => process.exit(2), 2000);
    } else {
      console.log(JSON.stringify({
        event: 'result', result: {
          status: 'SUCCESS', conversation_id: sessionId, response: text,
        },
      }));
    }
  `);
  const lines = [];
  const controller = new AbortController();
  let stopping = false;
  const log = console.log;
  const write = process.stdout.write;
  console.log = (line) => {
    lines.push(String(line));
    if (stopping && String(line).startsWith('[SESSION_ID] ')) controller.abort();
  };
  process.stdout.write = function (chunk, ...args) {
    if (String(chunk).startsWith('[CONTENT_DELTA] ')) {
      lines.push(String(chunk).trimEnd());
      return true;
    }
    return write.call(this, chunk, ...args);
  };
  try {
    const { cliHome, db, add } = taskDatabase(SECOND_SESSION);
    add(1, 2);
    db.close();
    const events = [];
    const params = { cwd: TMP_DIR, cliHome, runtimeSessionEpoch: 'old-version' };
    const result = await sendMessagePersistent({ ...params, message: 'legacy print works' }, {
      onBackgroundTasks: (id, tasks) => events.push([id, tasks.map(task => task.task_id)]),
    });
    assert.deepEqual(events, [[SECOND_SESSION, [SECOND_SESSION + '/task-1']], [SECOND_SESSION, []]]);
    assert.deepEqual(result, { outcome: 'completed', sessionId: SECOND_SESSION });
    const output = lines.join('\n');
    assert.equal(output.split('[MESSAGE_START]').length, 2);
    assert.match(output, /\[CONTENT_DELTA\] "legacy print works"/);

    lines.length = 0;
    stopping = true;
    const stopped = await sendMessagePersistent({ ...params, message: 'stop old print' }, { signal: controller.signal });
    assert.equal(stopped.outcome, 'cancelled');
    assert.doesNotMatch(lines.join('\n'), /\[SEND_ERROR\]/);
  } finally {
    console.log = log;
    process.stdout.write = write;
    if (previousBin === undefined) delete process.env.GEMINI_BIN;
    else process.env.GEMINI_BIN = previousBin;
  }
});

test('ACP emits a newly stored compact summary and usage without replaying previous step usage', async () => {
  const cliHome = mkdtempSync(join(TMP_DIR, 'stored-turn-'));
  const conversations = join(cliHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, FIRST_SESSION + '.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  insert.run(1, 14, null, null);
  insert.run(2, 15, null, Buffer.from([0x4a, 2, 0x10, 100]));
  const client = stubClient({
    async prompt() {
      insert.run(3, 14, null, null);
      insert.run(4, 15, null, Buffer.from([0x4a, 4, 0x10, 42, 0x18, 9]));
      insert.run(5, 15, null, Buffer.from([0x4a, 4, 0x10, 31, 0x18, 7]));
      const summary = Buffer.from('<summary>Earlier conversation</summary>');
      insert.run(6, 23, Buffer.concat([Buffer.from([0xf2, 1, summary.length + 2, 0x2a, summary.length]), summary]), null);
      this.onNotification('session/update', { sessionId: FIRST_SESSION, update: { sessionUpdate: 'usage_update', used: 400, size: 4096 } });
      return { stopReason: 'end_turn', usage: { inputTokens: 73, outputTokens: 16 } };
    },
  });
  const lines = [];
  const log = console.log;
  console.log = (line) => { lines.push(String(line)); };
  let output;
  try {
    const params = { sessionId: FIRST_SESSION, cwd: TMP_DIR, cliHome, runtimeSessionEpoch: 'stored-turn' };
    const deps = { clientFactory: () => client };
    const result = await sendMessagePersistent({ ...params, message: '/compact' }, deps);
    assert.equal(result.outcome, 'completed');
    output = lines.join('\n');

    lines.length = 0;
    client.prompt = async () => ({ stopReason: 'end_turn' });
    await sendMessagePersistent({ ...params, message: 'no committed user step yet' }, deps);
    assert.doesNotMatch(lines.join('\n'), /isCompactSummary|\[USAGE\]/);
  } finally {
    console.log = log;
    db.close();
  }
  assert.match(output, /"isCompactSummary":true.*Earlier conversation|Earlier conversation.*"isCompactSummary":true/);
  assert.match(output, /\[CONTEXT_USAGE\] \{"used":400,"size":4096\}/);
  const usages = output.split('\n').filter((line) => line.startsWith('[USAGE] '))
    .map((line) => JSON.parse(line.slice('[USAGE] '.length)));
  assert.deepEqual(usages.map((usage) => usage.input_tokens), [42, 31]);
  assert.deepEqual(usages.map((usage) => usage.output_tokens), [9, 7]);
});

async function captureContentDeltas(run) {
  const deltas = [];
  const write = process.stdout.write;
  process.stdout.write = (chunk, ...rest) => {
    const line = String(chunk);
    if (!line.startsWith('[CONTENT_DELTA] ')) return write.call(process.stdout, chunk, ...rest);
    deltas.push(JSON.parse(line.slice('[CONTENT_DELTA] '.length)));
    return true;
  };
  try {
    await run();
  } finally {
    process.stdout.write = write;
  }
  return deltas;
}

function recordingFactory(overrides = {}) {
  const clients = [];
  const factory = () => {
    const client = stubClient({
      setModel: async (modelId) => { client.models.push(modelId); },
      close: async () => { client.closedByService = true; },
      ...overrides,
    });
    client.models = [];
    clients.push(client);
    return client;
  };
  return { clients, factory };
}

test('a posture switch closes the warm runtime holding an older copy of the conversation', async () => {
  await shutdownPersistentRuntimes();
  const { clients, factory } = recordingFactory();
  const base = { message: 'hi', cwd: TMP_DIR, runtimeSessionEpoch: 'posture-switch', sessionId: FIRST_SESSION };
  try {
    for (const permissionMode of ['default', 'bypassPermissions', 'default']) {
      assert.equal((await sendMessagePersistent({ ...base, permissionMode }, { clientFactory: factory })).outcome, 'completed');
    }
    // Turn 3 must reload the conversation instead of reusing turn 1's process.
    assert.deepEqual(clients.map((client) => Boolean(client.closedByService)), [true, true, false]);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('a model the CLI rejects is reported instead of silently replaced', async () => {
  await shutdownPersistentRuntimes();
  const { factory } = recordingFactory({
    currentModelId: 'gemini-4-neon-high',
    setModel: async () => { throw new Error('Unknown model ID: gemini-3.8-flash-high'); },
  });
  try {
    const deltas = await captureContentDeltas(() => sendMessagePersistent({
      message: 'hi', cwd: TMP_DIR, runtimeSessionEpoch: 'rejected-model', model: 'gemini-3.8-flash-high', permissionMode: 'plan',
    }, { clientFactory: factory }));
    const notices = deltas.join('');
    assert.match(notices, /Model "gemini-3\.8-flash-high" was not accepted by Antigravity CLI \(Unknown model ID: gemini-3\.8-flash-high\); this turn uses "gemini-4-neon-high"/);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('a rejected read-only mode never sends the next prompt with previous edit permissions', async () => {
  const prompts = [];
  let currentMode;
  const { factory } = recordingFactory({
    setMode: async (modeId) => {
      if (modeId === 'plan') throw new Error('Unknown mode: plan');
      currentMode = modeId;
    },
    prompt: async () => { prompts.push(currentMode); return { stopReason: 'end_turn' }; },
  });
  const params = { message: 'hi', cwd: TMP_DIR, sessionId: FIRST_SESSION, runtimeSessionEpoch: 'rejected-plan' };
  try {
    const send = permissionMode => sendMessagePersistent({ ...params, permissionMode }, { clientFactory: factory });
    assert.equal((await send('acceptEdits')).outcome, 'completed');
    const result = await send('plan');
    assert.deepEqual(prompts, ['accept-edits']);
    assert.equal(result.outcome, 'error');
    assert.match(result.error, /Unknown mode: plan/);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

function encodeProtobufVarint(value) {
  const bytes = [];
  let v = value;
  while (v > 0x7f) {
    bytes.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  bytes.push(v);
  return Buffer.from(bytes);
}

function encodeProtobufBytes(fieldNumber, content) {
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
  return Buffer.concat([
    encodeProtobufVarint((fieldNumber << 3) | 2),
    encodeProtobufVarint(payload.length),
    payload,
  ]);
}

function buildStoredToolStepPayload({ callId, name, args = {}, resultText, wrapResult = true }) {
  const callBlob = Buffer.concat([
    encodeProtobufBytes(1, callId),
    encodeProtobufBytes(2, name),
    encodeProtobufBytes(3, JSON.stringify(args)),
  ]);
  const field5 = encodeProtobufBytes(4, callBlob);
  const renderField2 = wrapResult
    ? Buffer.concat([encodeProtobufBytes(1, resultText), encodeProtobufBytes(7, 'file:///tmp/output.txt')])
    : Buffer.from(resultText, 'utf8');
  const field140 = encodeProtobufBytes(2, renderField2);
  return Buffer.concat([
    encodeProtobufBytes(5, field5),
    encodeProtobufBytes(140, field140),
  ]);
}

function taskDatabase(sessionId) {
  const cliHome = mkdtempSync(join(TMP_DIR, 'tasks-'));
  const dir = join(cliHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, sessionId + '.db'));
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, task_details BLOB)');
  const insert = db.prepare('INSERT INTO steps VALUES (?, 132, ?, ?, ?)');
  const add = (idx, status, name = 'run_command') => insert.run(idx, status,
    buildStoredToolStepPayload({ callId: 'call-' + idx, name, resultText: '' }),
    Buffer.concat([
      encodeProtobufBytes(1, sessionId + '/task-' + idx),
      encodeProtobufBytes(3, 'private log tail'),
      encodeProtobufBytes(4, 'command'),
      encodeProtobufBytes(7, 'Job ' + idx),
      encodeProtobufBytes(8, Buffer.concat([Buffer.from([8]), encodeProtobufVarint(1720000000)])),
    ]));
  return { cliHome, db, add };
}

test('agy keeps late background jobs across prompts and reaps only idle processes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
  t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
  add(1, 2); // An abandoned row from the previous process.
  const events = [];
  let turn = 0;
  const client = stubClient({
    async prompt() {
      turn++;
      this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
        sessionUpdate: 'tool_call', toolCallId: turn === 1 ? 'call-2' : 'check', name: turn === 1 ? 'run_command' : 'manage_task',
        status: 'completed', rawOutput: 'ok',
      } });
      // An empty poll can run after the tool completes but before the prompt settles.
      if (turn === 1) {
        this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
          sessionUpdate: 'tool_call', toolCallId: 'call-3', name: 'schedule', status: 'completed',
        } });
        t.mock.timers.tick(1000);
      }
      return { stopReason: 'end_turn' };
    },
  });
  const send = () => sendMessagePersistent({
    cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'tasks', message: 'test',
  }, { clientFactory: () => client, onBackgroundTasks: (id, tasks) => events.push([id, tasks]) });
  assert.equal((await send()).outcome, 'completed');
  assert.deepEqual(events, []);
  // The first post-turn poll is empty too.
  t.mock.timers.tick(1010);
  add(2, 2);
  add(3, 9, 'schedule');
  add(4, 3);
  add(5, 6);
  t.mock.timers.tick(2000);
  const job = (idx, task_type, status = 'running') => ({
    status,
    task_id: FIRST_SESSION + '/task-' + idx, description: 'Job ' + idx, task_type, started_at: 1720000000000,
  });
  assert.deepEqual(events, [[FIRST_SESSION, [job(2, 'run_command'), job(3, 'schedule', 'waiting')]]]);
  db.exec('UPDATE steps SET status=2 WHERE idx=3');
  t.mock.timers.tick(1000);
  assert.deepEqual(events.at(-1), [FIRST_SESSION, [job(2, 'run_command'), job(3, 'schedule')]]);
  t.mock.timers.tick(310_000);
  await cleanupStaleRuntimes();
  assert.equal(getRuntimeSnapshot().runtimeCount, 1);
  db.exec('UPDATE steps SET status=3 WHERE idx=2');
  t.mock.timers.tick(1000);
  assert.deepEqual(events.at(-1), [FIRST_SESSION, [job(3, 'schedule')]]);
  assert.equal((await send()).outcome, 'completed');
  assert.equal(events.length, 3);
  db.exec('UPDATE steps SET status=3 WHERE idx=3');
  t.mock.timers.tick(1000);
  assert.deepEqual(events.at(-1), [FIRST_SESSION, []]);
  t.mock.timers.tick(310_000);
  await cleanupStaleRuntimes();
  assert.equal(getRuntimeSnapshot().runtimeCount, 0);
});

for (const first of [1, 2]) {
  test('same-session directories retain the other job when task ' + first + ' finishes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
    t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
    const events = [];
    const send = async (cwd, idx, epoch = 'shared') => sendMessagePersistent({
      cliHome, sessionId: FIRST_SESSION, cwd, runtimeSessionEpoch: epoch, message: 'test',
    }, {
      clientFactory: () => stubClient({
        async prompt() {
          this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
            sessionUpdate: 'tool_call', toolCallId: 'call-' + idx, title: 'Run Command', status: 'completed',
          } });
          add(idx, 2);
          return { stopReason: 'end_turn' };
        },
      }),
      onBackgroundTasks: (_, tasks) => events.push([epoch, ...tasks.map(task => task.description)]),
    });
    await send(TMP_DIR, 1);
    await send(cliHome, 2);
    await send(TMP_DIR, 3, 'separate');
    t.mock.timers.tick(1000);
    assert.deepEqual(events, [['shared', 'Job 1'], ['shared', 'Job 1', 'Job 2'], ['separate', 'Job 3']]);
    db.prepare('UPDATE steps SET status=3 WHERE idx=?').run(first);
    t.mock.timers.tick(1000);
    assert.deepEqual(events.at(-1), ['shared', 'Job ' + (3 - first)]);
    db.exec('UPDATE steps SET status=3 WHERE idx<=2');
    t.mock.timers.tick(1000);
    assert.deepEqual(events.at(-1), ['shared']);
  });
}

for (const first of ['acp', 'print']) {
  test('mixed transports preserve the other job when ' + first + ' ends first', async t => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
    const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
    t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
    const params = { cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'mixed', message: 'run' };
    const events = [];
    const onBackgroundTasks = (id, tasks) => events.push([id, ...tasks.map(task => task.description)]);
    await sendMessagePersistent(params, {
      clientFactory: () => stubClient({ async prompt() {
        this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
          sessionUpdate: 'tool_call', toolCallId: 'call-1', name: 'run_command', status: 'completed',
        } });
        add(1, 2);
        return { stopReason: 'end_turn' };
      } }),
      onBackgroundTasks,
    });
    const result = await sendMessagePersistent({ ...params, cwd: cliHome }, {
      clientFactory: () => stubClient({ async initialize() { throw new Error('ACP unavailable'); } }),
      onBackgroundTasks,
      sendPrint: async (_, control) => {
        control.onBackgroundTasks(FIRST_SESSION, [{ task_id: 'print', description: 'Print' }]);
        if (first === 'acp') {
          db.exec('UPDATE steps SET status=3');
          t.mock.timers.tick(1000);
          control.onBackgroundTasks(FIRST_SESSION, []);
        }
        // Also exercise cleanup when a cancelled print exits without a final snapshot.
        return { outcome: 'cancelled' };
      },
    });
    assert.equal(result.outcome, 'cancelled');
    if (first === 'print') {
      db.exec('UPDATE steps SET status=3');
      t.mock.timers.tick(1000);
    }
    assert.deepEqual(events, [
      [FIRST_SESSION, 'Job 1'], [FIRST_SESSION, 'Job 1', 'Print'],
      [FIRST_SESSION, first === 'acp' ? 'Print' : 'Job 1'], [FIRST_SESSION],
    ]);
  });
}

test('frequent commands cannot delay the next background poll', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
  t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
  const events = [];
  await sendMessagePersistent({
    cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'busy', message: 'run',
  }, {
    clientFactory: () => stubClient({ async prompt() {
      for (let idx = 1; idx <= 6; idx++) {
        this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
          sessionUpdate: 'tool_call', toolCallId: 'call-' + idx, name: 'run_command', status: 'completed',
        } });
        if (idx === 1) add(1, 2);
        if (idx === 4) db.exec('UPDATE steps SET status=3');
        t.mock.timers.tick(900);
      }
      events.push('prompt settled');
      return { stopReason: 'end_turn' };
    } }),
    onBackgroundTasks: (_, tasks) => events.push(tasks.length),
  });
  assert.deepEqual(events, [1, 0, 'prompt settled']);
});

test('failed resume read does not adopt an abandoned job, even before idle cleanup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
  t.after(async () => { resetSqliteCache(); await shutdownPersistentRuntimes(); db.close(); });
  add(1, 2);
  const events = [];
  resetSqliteCache({ unavailable: true });
  await sendMessagePersistent({
    cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'resume', message: 'test',
  }, {
    clientFactory: () => stubClient({ async prompt() {
      resetSqliteCache();
      return { stopReason: 'end_turn' };
    } }),
    onBackgroundTasks: (_, tasks) => events.push(tasks),
  });
  t.mock.timers.tick(310_000);
  await cleanupStaleRuntimes();
  assert.deepEqual(events, []);
  assert.equal(getRuntimeSnapshot().runtimeCount, 0);
});

test('idle cleanup checks for a delayed job after post-turn retries expire', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
  t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
  const events = [];
  await sendMessagePersistent({
    cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'late', message: 'test',
  }, {
    clientFactory: () => stubClient({ async prompt() {
      this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Run Command', status: 'completed',
      } });
      return { stopReason: 'end_turn' };
    } }),
    onBackgroundTasks: (_, tasks) => events.push(tasks),
  });
  for (const ms of [1000, 2000, 4000, 8000]) t.mock.timers.tick(ms);
  add(1, 2);
  t.mock.timers.tick(310_000);
  assert.deepEqual(events, []);
  await cleanupStaleRuntimes();
  assert.equal(events[0][0].description, 'Job 1');
  assert.equal(getRuntimeSnapshot().runtimeCount, 1);
});

test('optional task columns and non-string summaries do not invalidate the turn', t => {
  const { cliHome, db } = taskDatabase(FIRST_SESSION);
  t.after(() => db.close());
  db.prepare('INSERT INTO steps VALUES (1,132,2,?,?)').run(
    buildStoredToolStepPayload({ callId: 'c', name: 'run_command', args: { toolSummary: {} }, resultText: '' }),
    Buffer.concat([encodeProtobufBytes(1, 'id'), encodeProtobufBytes(4, 'description')]));
  const snapshot = () => readTurnStoredSnapshot(FIRST_SESSION, cliHome, { tasksAfter: -1 });
  assert.equal(snapshot().backgroundTasks[0].description, 'description');
  db.exec('ALTER TABLE steps DROP COLUMN status');
  assert.equal(snapshot().toolCallsByIdx.get(1).callId, 'c');
});

for (const missing of [false, true]) {
  test('resumed print excludes late prior jobs with ' + (missing ? 'no' : 'a') + ' pre-send snapshot', async t => {
    const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
    const path = join(cliHome, '.gemini', 'antigravity-cli', 'conversations', FIRST_SESSION + '.db');
    add(1, 3);
    add(2, 2);
    add(4, 2);
    db.exec('CREATE TABLE pending AS SELECT * FROM steps WHERE idx > 1; DELETE FROM steps WHERE idx > 1');
    db.close();
    if (missing) renameSync(path, path + '.saved');
    const original = process.env.GEMINI_BIN;
    t.after(() => {
      if (original === undefined) delete process.env.GEMINI_BIN;
      else process.env.GEMINI_BIN = original;
    });
    process.env.GEMINI_BIN = writeFakeAgy('resumed-print', `
      import { DatabaseSync } from 'node:sqlite';
      import { renameSync } from 'node:fs';
      for await (const chunk of process.stdin) {}
      const conversation_id = ${JSON.stringify(FIRST_SESSION)};
      const path = ${JSON.stringify(path)};
      if (${missing}) renameSync(path + '.saved', path);
      const db = new DatabaseSync(path);
      db.exec('INSERT INTO steps SELECT * FROM pending WHERE idx = 2');
      console.log(JSON.stringify({ event: 'init', conversation_id }));
      // The old job has committed but the new user step has not.
      await new Promise(resolve => setTimeout(resolve, 100));
      db.exec('INSERT INTO steps VALUES(3,14,3,NULL,NULL); INSERT INTO steps SELECT * FROM pending WHERE idx = 4');
      db.close();
      if (${missing}) console.log(JSON.stringify({ event: 'step_update', step_update: {
        conversation_id, step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
      } }));
      console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id, response: 'Done' } }));
    `);
    const events = [];
    const result = await sendPrintMessage({
      cliHome, cwd: TMP_DIR, sessionId: FIRST_SESSION, message: 'test', thinking: true,
    }, { onBackgroundTasks: (_, tasks) => events.push(tasks.map(task => task.description)) });
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(events, [['Job 4'], []]);
  });
}

test('print discovers a job after DONE during quiet output with thinking disabled', async t => {
  const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
  add(1, 3);
  db.close();
  const original = process.env.GEMINI_BIN;
  t.after(() => {
    if (original === undefined) delete process.env.GEMINI_BIN;
    else process.env.GEMINI_BIN = original;
  });
  process.env.GEMINI_BIN = writeFakeAgy('late-print', `
    import { DatabaseSync } from 'node:sqlite';
    for await (const chunk of process.stdin) {}
    const conversation_id = ${JSON.stringify(FIRST_SESSION)};
    console.log(JSON.stringify({ event: 'init', conversation_id }));
    console.log(JSON.stringify({ event: 'step_update', step_update: {
      conversation_id, step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'run_command',
    } }));
    await new Promise(resolve => setTimeout(resolve, 200));
    const db = new DatabaseSync(${JSON.stringify(join(cliHome, '.gemini', 'antigravity-cli', 'conversations', FIRST_SESSION + '.db'))});
    db.exec('UPDATE steps SET status=2');
    await new Promise(resolve => setTimeout(resolve, 1200));
    // The forced read at result time is too late to discover this job.
    db.exec('UPDATE steps SET status=3');
    db.close();
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', conversation_id, response: 'Done' } }));
  `);
  const events = [];
  const result = await sendPrintMessage({ cliHome, cwd: TMP_DIR, message: 'test', thinking: false }, {
    onBackgroundTasks: (_, tasks) => events.push(tasks.length),
  });
  assert.equal(result.outcome, 'completed');
  assert.deepEqual(events, [1, 0]);
});

test('background task monitor stays closed if ACP exits as the prompt resolves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const { cliHome, db, add } = taskDatabase(FIRST_SESSION);
  t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
  const events = [];
  let onExit;
  const client = stubClient({
    async prompt() {
      this.onNotification('session/update', { sessionId: FIRST_SESSION, update: {
        sessionUpdate: 'tool_call', toolCallId: 'call-2', name: 'run_command', status: 'completed', rawOutput: 'ok',
      } });
      add(2, 2);
      this.alive = false;
      onExit();
      return { stopReason: 'end_turn' };
    },
  });
  const result = await sendMessagePersistent({
    cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'exit-race', message: 'test',
  }, {
    clientFactory: (opts) => { onExit = opts.onExit; return client; },
    onBackgroundTasks: (id, tasks) => events.push([id, tasks]),
  });
  assert.equal(result.outcome, 'completed');
  t.mock.timers.tick(2000);
  assert.deepEqual(events, []);
});

test('manage_task backfills missing receipts once from SQLite', (t) => {
  const results = [];
  const resolveToolOutput = t.mock.fn(() => 'Job stopped');
  const handler = createAgyAcpTurnHandler({
    emitToolUse: () => {},
    resolveToolOutput,
    emitToolResult: result => results.push(result),
  });
  const update = { sessionUpdate: 'tool_call_update', toolCallId: 'check', name: 'manage_task', status: 'completed', content: [] };
  handler.handleNotification('session/update', { update });
  handler.handleNotification('session/update', { update });
  assert.equal(resolveToolOutput.mock.callCount(), 1);
  assert.deepEqual(results, [{ toolUseId: 'check', content: 'Job stopped', isError: false }]);
});

test('createAgyAcpTurnHandler backfills empty invoke_subagent output via resolveToolOutput only', () => {
  const events = [];
  const resolvedCalls = [];
  const childId = 'e991ad7d-c577-44cc-887a-ba4748005903';
  const handler = createAgyAcpTurnHandler({
    emitToolUse: (t) => events.push(['tool_use', t.id, t.name]),
    emitToolResult: (r) => events.push(['tool_result', r.toolUseId, r.isError, r.content]),
    resolveToolOutput: (...args) => {
      resolvedCalls.push(args);
      return `Created the following subagent:\n{"conversationId": "${childId}"}`;
    },
  });

  // invoke_subagent completes with no rawOutput/content (live agy acp behavior) -> backfill runs
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sub_1',
      name: 'invoke_subagent',
      status: 'in_progress',
      rawInput: { Role: 'Standards Reviewer', TypeName: 'research', Prompt: 'Check code' },
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_sub_1',
      name: 'invoke_subagent',
      status: 'completed',
      rawInput: { Role: 'Standards Reviewer', TypeName: 'research', Prompt: 'Check code' },
    },
  });

  // invoke_subagent completes with content: [] (empty ACP content list) -> treated as missing output, backfill runs
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sub_empty_content',
      name: 'invoke_subagent',
      status: 'in_progress',
      rawInput: { Role: 'Spec Reviewer', TypeName: 'research', Prompt: 'Check spec' },
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_sub_empty_content',
      name: 'invoke_subagent',
      status: 'completed',
      content: [],
      rawInput: { Role: 'Spec Reviewer', TypeName: 'research', Prompt: 'Check spec' },
    },
  });

  // Unrelated tool completing with empty output or content: [] must not trigger DB backfill or emit "[]"
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_read_1',
      name: 'read_file',
      status: 'completed',
      content: [],
    },
  });

  // invoke_subagent that already includes rawOutput must keep it without calling DB backfill
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sub_with_output',
      name: 'invoke_subagent',
      status: 'completed',
      rawOutput: 'ACP inline output',
    },
  });

  // Failed invoke_subagent with empty output must report error without calling DB backfill
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sub_failed',
      name: 'invoke_subagent',
      status: 'failed',
    },
  });

  assert.deepEqual(resolvedCalls, [
    ['call_sub_1'],
    ['call_sub_empty_content'],
  ]);
  assert.deepEqual(events, [
    ['tool_use', 'call_sub_1', 'invoke_subagent'],
    ['tool_result', 'call_sub_1', false, `Created the following subagent:\n{"conversationId": "${childId}"}`],
    ['tool_use', 'call_sub_empty_content', 'invoke_subagent'],
    ['tool_result', 'call_sub_empty_content', false, `Created the following subagent:\n{"conversationId": "${childId}"}`],
    ['tool_use', 'call_read_1', 'read_file'],
    ['tool_result', 'call_read_1', false, ''],
    ['tool_use', 'call_sub_with_output', 'invoke_subagent'],
    ['tool_result', 'call_sub_with_output', false, 'ACP inline output'],
    ['tool_use', 'call_sub_failed', 'invoke_subagent'],
    ['tool_result', 'call_sub_failed', true, 'failed'],
  ]);
});

test('sendMessagePersistent backfills missing invoke_subagent ACP output from conversation SQLite DB', async () => {
  await shutdownPersistentRuntimes();
  const cliHome = mkdtempSync(join(TMP_DIR, 'subagent-output-'));
  const conversations = join(cliHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, FIRST_SESSION + '.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  const childId = '99e8e096-d115-439c-bd6e-77a426a159eb';
  const secondChildId = '44f1c201-8b42-4d6e-9f1a-33b8c9d0e112';
  const storedOutput = `Created the following subagent:\n{\n  "conversationId":  "${childId}"\n}`;
  const secondStoredOutput = `Created the following subagent:\n{\n  "conversationId":  "${secondChildId}"\n}`;
  const payload = buildStoredToolStepPayload({
    callId: 'call_sub_live',
    name: 'invoke_subagent',
    args: { Role: 'Spec Reviewer', TypeName: 'self', Prompt: 'Audit diff' },
    resultText: storedOutput,
    wrapResult: true,
  });
  const emptyContentPayload = buildStoredToolStepPayload({
    callId: 'call_sub_empty_list',
    name: 'invoke_subagent',
    args: { Role: 'Standards Reviewer', TypeName: 'self', Prompt: 'Audit standards' },
    resultText: secondStoredOutput,
    wrapResult: true,
  });

  assert.equal(extractStepToolResultText(payload), storedOutput);

  insert.run(1, 14, null, null);
  const client = stubClient({
    async prompt() {
      insert.run(2, 14, null, null);
      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sub_live',
          name: 'invoke_subagent',
          status: 'in_progress',
          rawInput: { Role: 'Spec Reviewer', TypeName: 'self', Prompt: 'Audit diff' },
        },
      });
      insert.run(3, 132, payload, null);
      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sub_live',
          name: 'invoke_subagent',
          status: 'completed',
          rawInput: { Role: 'Spec Reviewer', TypeName: 'self', Prompt: 'Audit diff' },
        },
      });

      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'call_sub_empty_list',
          name: 'invoke_subagent',
          status: 'in_progress',
          rawInput: { Role: 'Standards Reviewer', TypeName: 'self', Prompt: 'Audit standards' },
        },
      });
      insert.run(4, 132, emptyContentPayload, null);
      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_sub_empty_list',
          name: 'invoke_subagent',
          status: 'completed',
          content: [],
          rawInput: { Role: 'Standards Reviewer', TypeName: 'self', Prompt: 'Audit standards' },
        },
      });
      return { stopReason: 'end_turn' };
    },
  });

  const lines = [];
  const log = console.log;
  console.log = (line) => { lines.push(String(line)); };
  try {
    const result = await sendMessagePersistent(
      { sessionId: FIRST_SESSION, message: 'review', cwd: TMP_DIR, cliHome, runtimeSessionEpoch: 'subagent-output' },
      { clientFactory: () => client },
    );
    assert.equal(result.outcome, 'completed');
    assert.equal(readStoredToolResultText(FIRST_SESSION, 'call_sub_live', cliHome, 1), storedOutput);
    assert.equal(readStoredToolResultText(FIRST_SESSION, 'call_sub_empty_list', cliHome, 1), secondStoredOutput);
  } finally {
    console.log = log;
    db.close();
    await shutdownPersistentRuntimes();
  }

  const omittedResultLine = lines.find((line) => line.includes('"type":"tool_result"') && line.includes('call_sub_live'));
  assert.ok(omittedResultLine, 'should emit tool_result when content is omitted');
  assert.ok(omittedResultLine.includes(childId), 'omitted content must recover conversationId from DB');

  const emptyListResultLine = lines.find((line) => line.includes('"type":"tool_result"') && line.includes('call_sub_empty_list'));
  assert.ok(emptyListResultLine, 'should emit tool_result when content is []');
  assert.ok(emptyListResultLine.includes(secondChildId), 'content: [] must recover conversationId from DB instead of emitting "[]"');
});

test('sendMessagePersistent marks pending ask_question as error on max_tokens and refusal stops', async () => {
  for (const stopReason of ['max_tokens', 'refusal']) {
    await shutdownPersistentRuntimes();
    const askId = `call_ask_${stopReason}`;
    const client = stubClient({
      async prompt() {
        this.onNotification('session/update', {
          sessionId: FIRST_SESSION,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: askId,
            name: 'ask_question',
            status: 'pending',
            rawInput: { questions: [{ question: 'Proceed?', options: ['Yes', 'No'] }] },
          },
        });
        return { stopReason };
      },
    });

    const lines = [];
    const log = console.log;
    console.log = (line) => { lines.push(String(line)); };
    try {
      const result = await sendMessagePersistent(
        { sessionId: FIRST_SESSION, message: 'ask', cwd: TMP_DIR, runtimeSessionEpoch: `abnormal-${stopReason}` },
        { clientFactory: () => client },
      );
      assert.equal(result.outcome, 'completed');
    } finally {
      console.log = log;
      await shutdownPersistentRuntimes();
    }

    const toolResultLine = lines.find((line) => line.includes('"type":"tool_result"') && line.includes(askId));
    assert.ok(toolResultLine, `should emit tool_result for ${stopReason}`);
    const payload = JSON.parse(toolResultLine.replace(/^\[MESSAGE\]\s*/, ''));
    const block = payload.message.content[0];
    assert.equal(block.tool_use_id, askId);
    assert.equal(block.is_error, true, `pending ask_question must fail on ${stopReason}`);
    assert.equal(block.content, 'interrupted');
  }
});

test('createAgyAcpTurnHandler settles pending ask_question cleanly on turn completion without marking interrupted', () => {
  const events = [];
  const handler = createAgyAcpTurnHandler({
    emitToolUse: (t) => events.push(['tool_use', t.id, t.name]),
    emitToolResult: (r) => events.push(['tool_result', r.toolUseId, r.isError, r.content]),
  });

  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_ask_1',
      name: 'ask_question',
      status: 'in_progress',
      rawInput: { questions: [{ question: 'Pick a color', options: ['Red', 'Blue'] }] },
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_ask_1',
      name: 'ask_question',
      status: 'pending',
      rawInput: { questions: [{ question: 'Pick a color', options: ['Red', 'Blue'] }] },
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_ask_in_progress',
      name: 'ask_question',
      status: 'in_progress',
      rawInput: { questions: [{ question: 'Confirm?', options: ['Yes', 'No'] }] },
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_cmd_1',
      name: 'run_command',
      status: 'in_progress',
    },
  });

  handler.flushUnresolvedTools('interrupted', { turnCompleted: true });

  assert.deepEqual(events, [
    ['tool_use', 'call_ask_1', 'ask_question'],
    ['tool_use', 'call_ask_in_progress', 'ask_question'],
    ['tool_use', 'call_cmd_1', 'run_command'],
    ['tool_result', 'call_ask_1', false, ''],
    ['tool_result', 'call_ask_in_progress', false, ''],
    ['tool_result', 'call_cmd_1', true, 'interrupted'],
  ]);
});

test('createAgyAcpTurnHandler still marks pending ask_question cancelled when turn is aborted', () => {
  const events = [];
  const handler = createAgyAcpTurnHandler({
    emitToolUse: (t) => events.push(['tool_use', t.id, t.name]),
    emitToolResult: (r) => events.push(['tool_result', r.toolUseId, r.isError, r.content]),
  });

  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_ask_cancel',
      name: 'ask_question',
      status: 'pending',
    },
  });

  handler.flushUnresolvedTools('cancelled');

  assert.deepEqual(events, [
    ['tool_use', 'call_ask_cancel', 'ask_question'],
    ['tool_result', 'call_ask_cancel', true, 'cancelled'],
  ]);
});

test('createAgyAcpTurnHandler ignores priorSettledTools replayed in a follow-up turn', () => {
  const events = [];
  const settled = [];
  const handler = createAgyAcpTurnHandler({
    priorSettledTools: new Set(['call_ask_prev']),
    onToolSettled: (id) => settled.push(id),
    emitToolUse: (t) => events.push(['tool_use', t.id, t.name]),
    emitToolResult: (r) => events.push(['tool_result', r.toolUseId, r.isError, r.content]),
  });

  // Live agy acp replays in_progress -> completed for Turn 1's ask_question on Turn 2
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_ask_prev',
      name: 'ask_question',
      status: 'in_progress',
      rawInput: { questions: [{ question: 'Pick one', options: ['A', 'B'] }] },
    },
  });
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_ask_prev',
      name: 'ask_question',
      status: 'completed',
      rawInput: { questions: [{ question: 'Pick one', options: ['A', 'B'] }] },
    },
  });
  // A fresh tool in Turn 2 still emits normally
  handler.handleNotification('session/update', {
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_new_2',
      name: 'read_file',
      status: 'completed',
      rawOutput: 'ok',
    },
  });

  assert.deepEqual(events, [
    ['tool_use', 'call_new_2', 'read_file'],
    ['tool_result', 'call_new_2', false, 'ok'],
  ]);
  assert.deepEqual(settled, ['call_new_2']);
});

test('sendMessagePersistent does not duplicate Turn 1 ask_question card when Turn 2 replays its completion', async () => {
  await shutdownPersistentRuntimes();
  const cliHome = mkdtempSync(join(TMP_DIR, 'ask-dedup-'));
  const conversations = join(cliHome, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, FIRST_SESSION + '.db'));
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB)');
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  const askInput = { questions: [{ question: 'Pick one', options: ['A', 'B'] }] };
  const askPayload = buildStoredToolStepPayload({
    callId: 'call_ask_dup',
    name: 'ask_question',
    args: askInput,
    resultText: 'waiting',
    wrapResult: true,
  });

  let turn = 0;
  const clientFactory = () => stubClient({
    async prompt() {
      turn += 1;
      if (turn === 1) {
        insert.run(1, 14, null, null);
        insert.run(2, 132, askPayload, null);
        this.onNotification('session/update', {
          sessionId: FIRST_SESSION,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_ask_dup',
            name: 'ask_question',
            status: 'in_progress',
            rawInput: askInput,
          },
        });
        this.onNotification('session/update', {
          sessionId: FIRST_SESSION,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_ask_dup',
            name: 'ask_question',
            status: 'pending',
            rawInput: askInput,
          },
        });
        return { stopReason: 'end_turn' };
      }

      // Persist each turn's user step (step_type = 14) like real agy so maxUserIdx advances
      // past Turn 1's idx = 2 before Turn 3 cold-restarts.
      insert.run(turn * 10, 14, null, null);
      // Turn 2 (and Turn 3 after cold restart): agy acp replays the Turn 1 ask_question completion
      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_ask_dup',
          name: 'ask_question',
          status: 'in_progress',
          rawInput: askInput,
        },
      });
      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'call_ask_dup',
          name: 'ask_question',
          status: 'completed',
          rawInput: askInput,
        },
      });
      this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Follow-up answer ' + turn },
        },
      });
      return { stopReason: 'end_turn' };
    },
  });

  const lines = [];
  const log = console.log;
  const origWrite = process.stdout.write.bind(process.stdout);
  console.log = (line) => { lines.push(String(line)); };
  process.stdout.write = (chunk, ...rest) => {
    const str = String(chunk);
    if (str.startsWith('[')) {
      lines.push(str.trimEnd());
      return true;
    }
    return origWrite(chunk, ...rest);
  };

  try {
    const base = { sessionId: FIRST_SESSION, cwd: TMP_DIR, cliHome, runtimeSessionEpoch: 'ask-dedup' };

    // Turn 1: emits ask_question once and settles cleanly
    const r1 = await sendMessagePersistent({ ...base, message: 'ask me' }, { clientFactory });
    assert.equal(r1.outcome, 'completed');
    assert.equal(lines.filter((l) => l.includes('"type":"tool_use"') && l.includes('call_ask_dup')).length, 1);
    assert.equal(lines.filter((l) => l.includes('"type":"tool_result"') && l.includes('call_ask_dup')).length, 1);

    // Turn 2 (warm runtime): must NOT emit duplicate ask_question tool_use or tool_result
    lines.length = 0;
    const r2 = await sendMessagePersistent({ ...base, message: 'Option A' }, { clientFactory });
    assert.equal(r2.outcome, 'completed');
    assert.equal(lines.filter((l) => l.includes('call_ask_dup')).length, 0);
    assert.ok(lines.some((l) => l.includes('Follow-up answer 2')));

    // Turn 3 (cold runtime after restart): SQLite snapshot still suppresses replayed call_ask_dup
    await shutdownPersistentRuntimes();
    lines.length = 0;
    const r3 = await sendMessagePersistent({ ...base, message: 'Option A again' }, { clientFactory });
    assert.equal(r3.outcome, 'completed');
    assert.equal(lines.filter((l) => l.includes('call_ask_dup')).length, 0);
    assert.ok(lines.some((l) => l.includes('Follow-up answer 3')));
  } finally {
    console.log = log;
    process.stdout.write = origWrite;
    db.close();
    await shutdownPersistentRuntimes();
  }
});

test('Default (CLI) after a picked model restarts agy so it chooses its own model', async () => {
  await shutdownPersistentRuntimes();
  const { clients, factory } = recordingFactory();
  const base = { message: 'hi', cwd: TMP_DIR, runtimeSessionEpoch: 'default-model', sessionId: FIRST_SESSION };
  try {
    await sendMessagePersistent({ ...base, model: 'gemini-4-carbon-medium' }, { clientFactory: factory });
    await sendMessagePersistent({ ...base, model: 'auto' }, { clientFactory: factory });
    await sendMessagePersistent({ ...base, model: 'auto' }, { clientFactory: factory });
    assert.deepEqual(clients.map((client) => client.models), [['gemini-4-carbon-medium'], []]);
    assert.deepEqual(clients.map((client) => Boolean(client.closedByService)), [true, false]);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('bypassPermissions skips session/set_mode and independent geminiSandbox combines with modes', async () => {
  await shutdownPersistentRuntimes();
  const seenExtraArgs = [];
  const seenModes = [];
  const factory = (opts) => {
    seenExtraArgs.push(opts.extraArgs);
    const modeCalls = [];
    seenModes.push(modeCalls);
    return {
      alive: true,
      activeSessionId: '',
      currentModeId: '',
      currentModelId: '',
      onNotification: null,
      addActivityListener: () => () => {},
      initialize: async () => ({ protocolVersion: 1 }),
      ensureSession: async ({ sessionId }) => {
        const id = sessionId || FIRST_SESSION;
        return { sessionId: id, resumed: Boolean(sessionId), created: !sessionId };
      },
      setModel: async () => {},
      setMode: async (modeId) => { modeCalls.push(modeId); },
      prompt: async () => ({ stopReason: 'end_turn' }),
      cancel: () => {},
      close: async () => {},
    };
  };
  const base = { message: 'hi', cwd: TMP_DIR, runtimeSessionEpoch: 'sandbox-combo', sessionId: FIRST_SESSION };
  try {
    await sendMessagePersistent({ ...base, permissionMode: 'auto', geminiSandbox: true }, { clientFactory: factory });
    await sendMessagePersistent({ ...base, permissionMode: 'bypassPermissions', geminiSandbox: true }, { clientFactory: factory });
    assert.deepEqual(seenExtraArgs, [
      ['--sandbox'],
      ['--dangerously-skip-permissions', '--sandbox'],
    ]);
    assert.deepEqual(seenModes, [
      ['auto'],
      [], // bypass posture must NOT downgrade the process via session/set_mode('default')
    ]);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('ACP mode switches preserve the last selection when the previous switch is pending', async () => {
  const client = new AgyAcpClient({ bin: FAKE_BIN, cwd: TMP_DIR });
  try {
    await client.ensureSession();
    assert.equal(client.currentModeId, 'default');

    await Promise.all([client.setMode('auto'), client.setMode('default')]);

    assert.equal(client.currentModeId, 'default');
  } finally {
    await client.close();
  }
});

test('setPermissionModePersistent requires matching runtime identity', async () => {
  const modeCalls = [];
  const client = stubClient({ setMode: async (modeId) => { modeCalls.push(modeId); } });
  const identity = { sessionId: FIRST_SESSION, runtimeSessionEpoch: 'exact-match' };
  try {
    const result = await sendMessagePersistent(
      { ...identity, message: 'run', cwd: TMP_DIR, cliHome: TMP_DIR },
      { clientFactory: () => client },
    );
    assert.equal(result.outcome, 'completed');

    for (const mismatchedIdentity of [
      { ...identity, sessionId: FIRST_SESSION + '\n' },
      { ...identity, sessionId: SECOND_SESSION },
      { ...identity, runtimeSessionEpoch: 'other-epoch' },
      {},
    ]) {
      assert.equal(await setPermissionModePersistent({
        ...mismatchedIdentity, permissionMode: 'auto',
      }), 'not-applied');
    }
    assert.deepEqual(modeCalls, ['default']);
    assert.equal(await setPermissionModePersistent({ ...identity, permissionMode: 'auto' }), 'applied');
    assert.deepEqual(modeCalls, ['default', 'auto']);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent records a mode selected while the ACP session is loading', async () => {
  await shutdownPersistentRuntimes();
  let releaseSessionLoad;
  let notifySessionLoadStarted;
  const sessionLoadStarted = new Promise((resolve) => { notifySessionLoadStarted = resolve; });
  const sessionLoad = new Promise((resolve) => { releaseSessionLoad = resolve; });
  const modeCalls = [];
  const client = stubClient({
    async ensureSession() {
      notifySessionLoadStarted();
      await sessionLoad;
      return { sessionId: FIRST_SESSION, resumed: true, created: false };
    },
    async setMode(modeId) { modeCalls.push(modeId); },
  });
  const identity = { sessionId: FIRST_SESSION, runtimeSessionEpoch: 'mode-during-load' };
  try {
    const turn = sendMessagePersistent({
      ...identity,
      message: 'run',
      cwd: TMP_DIR,
      permissionMode: 'default',
    }, { clientFactory: () => client });
    await sessionLoadStarted;

    assert.equal(await setPermissionModePersistent({
      ...identity,
      permissionMode: 'plan',
    }), 'deferred-until-session-ready');

    releaseSessionLoad();
    assert.equal((await turn).outcome, 'completed');
    assert.deepEqual(modeCalls, ['plan']);
  } finally {
    releaseSessionLoad?.();
    await shutdownPersistentRuntimes();
  }
});

test('a mode selected while the initial mode RPC is pending takes effect before the prompt', async () => {
  const identity = { sessionId: FIRST_SESSION, runtimeSessionEpoch: 'mode-during-setup' };
  const events = [];
  const client = stubClient({
    async setMode(modeId) {
      events.push(modeId);
      if (modeId === 'accept-edits') {
        await setPermissionModePersistent({ ...identity, permissionMode: 'plan' });
      }
    },
    async prompt() {
      events.push('prompt');
      return { stopReason: 'end_turn' };
    },
  });
  try {
    const result = await sendMessagePersistent(
      { ...identity, message: 'run', cwd: TMP_DIR, permissionMode: 'acceptEdits' },
      { clientFactory: () => client },
    );
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(events, ['accept-edits', 'plan', 'prompt']);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent does not report a deferred downgrade for an idle bypass runtime', async () => {
  await shutdownPersistentRuntimes();
  const client = stubClient();
  const identity = { sessionId: FIRST_SESSION, runtimeSessionEpoch: 'idle-bypass' };
  try {
    const turn = await sendMessagePersistent({
      ...identity,
      message: 'run',
      cwd: TMP_DIR,
      permissionMode: 'bypassPermissions',
    }, { clientFactory: () => client });
    assert.equal(turn.outcome, 'completed');

    assert.equal(await setPermissionModePersistent({
      ...identity,
      permissionMode: 'plan',
    }), 'not-applied');
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent reports RPC rejection', async () => {
  const client = stubClient({
    async setMode(modeId) {
      if (modeId === 'plan') throw new Error('CLI refused this mode');
    },
  });
  const identity = { sessionId: FIRST_SESSION, runtimeSessionEpoch: 'mode-rejected' };
  try {
    const result = await sendMessagePersistent(
      { ...identity, message: 'run', cwd: TMP_DIR, cliHome: TMP_DIR },
      { clientFactory: () => client },
    );
    assert.equal(result.outcome, 'completed');

    await assert.rejects(setPermissionModePersistent({
      ...identity, permissionMode: 'plan',
    }), /CLI refused this mode/);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

async function startInFlightTurn({ epoch, permissionMode = 'default', onSetMode = null, onPermission }) {
  await shutdownPersistentRuntimes();
  const modeCalls = [];
  let serverRequestHandler = null;
  let lastResponse = null;
  let askCount = 0;
  let resolvePrompt = null;
  const factory = (opts) => {
    serverRequestHandler = opts.onServerRequest;
    const client = {
      alive: true,
      activeSessionId: FIRST_SESSION,
      currentModeId: 'default',
      currentModelId: '',
      onNotification: null,
      addActivityListener: () => () => {},
      initialize: async () => ({ protocolVersion: 1 }),
      ensureSession: async () => ({ sessionId: FIRST_SESSION, resumed: true, created: false }),
      setModel: async () => {},
      setMode: async (modeId) => {
        modeCalls.push(modeId);
        if (onSetMode) {
          await onSetMode(modeId, client);
        }
        client.currentModeId = modeId;
      },
      respond: (_id, res) => { lastResponse = res; },
      prompt: async () => new Promise((resolve) => { resolvePrompt = resolve; }),
      cancel: () => {},
      close: async () => { client.alive = false; },
    };
    return client;
  };
  const turnPromise = sendMessagePersistent(
    {
      message: 'run',
      cwd: TMP_DIR,
      runtimeSessionEpoch: epoch,
      sessionId: FIRST_SESSION,
      permissionMode,
    },
    {
      clientFactory: factory,
      requestPermission: async () => {
        askCount += 1;
        return onPermission ? onPermission() : false;
      },
    },
  );
  for (let i = 0; i < 50 && !resolvePrompt; i += 1) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(resolvePrompt, 'prompt should be in flight');
  return {
    modeCalls,
    getAskCount: () => askCount,
    getLastResponse: () => lastResponse,
    requestToolPermission: (toolCallId, requestId, identity = { sessionId: FIRST_SESSION }) => serverRequestHandler(
      'session/request_permission',
      {
        ...identity,
        toolCall: { toolCallId, name: 'run_command', rawInput: { CommandLine: 'ls' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      },
      requestId,
      { hasPendingPrompt: true, respond: (_id, res) => { lastResponse = res; } },
    ),
    finish: async () => {
      resolvePrompt({ stopReason: 'end_turn' });
      return turnPromise;
    },
  };
}

test('bypass only approves permission requests for the session currently prompting', async () => {
  const turn = await startInFlightTurn({ epoch: 'permission-owner', permissionMode: 'bypassPermissions' });
  const cancelled = { outcome: { outcome: 'cancelled' } };
  try {
    await turn.requestToolPermission('foreign', 1, { sessionId: SECOND_SESSION });
    assert.deepEqual(turn.getLastResponse(), cancelled);
    await turn.requestToolPermission('missing', 2, {});
    assert.deepEqual(turn.getLastResponse(), cancelled);
    await turn.requestToolPermission('current', 3, { session_id: FIRST_SESSION });
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'selected', optionId: 'allow_once' } });
    await turn.finish();
    await turn.requestToolPermission('idle', 4);
    assert.deepEqual(turn.getLastResponse(), cancelled);
    assert.equal(turn.getAskCount(), 0);
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('a late approval cannot outlive its turn', async () => {
  let approve;
  const turn = await startInFlightTurn({
    epoch: 'permission-expiry',
    onPermission: () => new Promise((resolve) => { approve = resolve; }),
  });
  try {
    const pending = turn.requestToolPermission('current', 1);
    assert.equal(turn.getAskCount(), 1);
    await turn.finish();
    approve(true);
    await pending;
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'cancelled' } });
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('a permission request in the same stdout batch as end_turn is cancelled', async () => {
  let response;
  const clientFactory = (opts) => {
    const client = new AgyAcpClient(opts);
    client.initialized = true;
    client.activeSessionId = FIRST_SESSION;
    client._writeJson = (msg) => {
      if (msg.method !== 'session/prompt') return;
      client._handleStdoutLine(JSON.stringify({ id: msg.id, result: { stopReason: 'end_turn' } }));
      client._handleStdoutLine(JSON.stringify({
        id: 'late', method: 'session/request_permission',
        params: { sessionId: FIRST_SESSION, options: [{ optionId: 'allow_once', kind: 'allow_once' }] },
      }));
    };
    client.respond = (_, result) => { response = result; };
    return client;
  };
  try {
    const result = await sendMessagePersistent({
      message: 'run', cwd: TMP_DIR, runtimeSessionEpoch: 'same-batch',
      sessionId: FIRST_SESSION, permissionMode: 'bypassPermissions',
    }, { clientFactory });
    assert.equal(result.outcome, 'completed');
    assert.deepEqual(response, { outcome: { outcome: 'cancelled' } });
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent hot-swaps ACP modes and enables mid-turn bypass auto-approve', async () => {
  const turn = await startInFlightTurn({ epoch: 'live-swap', permissionMode: 'default' });
  try {
    await turn.requestToolPermission('foreign', 98, { session_id: SECOND_SESSION });
    assert.equal(turn.getAskCount(), 0);
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'cancelled' } });

    // 1. Live switch among ACP-native modes calls session/set_mode immediately.
    assert.equal(await setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'live-swap',
      permissionMode: 'auto',
    }), 'applied');
    assert.deepEqual(turn.modeCalls, ['default', 'auto']);

    // 2. Live switch INTO bypassPermissions updates live.permissionMode without
    // sending session/set_mode('default'), and subsequent permission requests
    // auto-approve without invoking requestPermission.
    assert.equal(await setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'live-swap',
      permissionMode: 'bypassPermissions',
    }), 'applied');
    assert.deepEqual(turn.modeCalls, ['default', 'auto']);

    await turn.requestToolPermission('c-live', 99);
    assert.equal(turn.getAskCount(), 0, 'mid-turn bypass must auto-approve without popping Java dialog');
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    const result = await turn.finish();
    assert.equal(result.outcome, 'completed');
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent refuses downgrade on a bypass-spawned runtime without mutating live posture', async () => {
  const turn = await startInFlightTurn({ epoch: 'bypass-no-downgrade', permissionMode: 'bypassPermissions' });
  try {
    const switchStatus = await setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'bypass-no-downgrade',
      permissionMode: 'plan',
    });
    assert.equal(switchStatus, 'deferred-until-next-turn');
    assert.deepEqual(turn.modeCalls, []);

    await turn.requestToolPermission('c-bypass', 100);
    assert.equal(turn.getAskCount(), 0, 'bypass runtime posture must stay consistent until next turn spawns fresh');
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    const completedTurn = await turn.finish();
    assert.equal(completedTurn.outcome, 'completed');
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent preserves active mid-turn bypass when a subsequent setMode is rejected', async () => {
  const turn = await startInFlightTurn({
    epoch: 'reject-keeps-bypass',
    permissionMode: 'default',
    onSetMode: async (modeId) => {
      if (modeId === 'plan') throw new Error('CLI refused plan');
    },
  });
  try {
    assert.equal(await setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'reject-keeps-bypass',
      permissionMode: 'bypassPermissions',
    }), 'applied');

    await assert.rejects(setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'reject-keeps-bypass',
      permissionMode: 'plan',
    }), /CLI refused plan/);

    await turn.requestToolPermission('c-still-bypass', 101);
    assert.equal(turn.getAskCount(), 0, 'rejected switch must not silently disable active mid-turn bypass');
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    const result = await turn.finish();
    assert.equal(result.outcome, 'completed');
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('setPermissionModePersistent does not let a slow in-flight setMode overwrite a newer mid-turn bypass', async () => {
  let releaseAutoRpc = null;
  const turn = await startInFlightTurn({
    epoch: 'in-flight-vs-bypass',
    permissionMode: 'default',
    onSetMode: async (modeId) => {
      if (modeId === 'auto') {
        await new Promise((resolve) => { releaseAutoRpc = resolve; });
      }
    },
  });
  try {
    const slowAutoSwitch = setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'in-flight-vs-bypass',
      permissionMode: 'auto',
    });
    for (let i = 0; i < 50 && !releaseAutoRpc; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(releaseAutoRpc, 'auto setMode RPC should be in flight');

    // User immediately switches to bypassPermissions before setMode('auto') settles.
    assert.equal(await setPermissionModePersistent({
      sessionId: FIRST_SESSION,
      runtimeSessionEpoch: 'in-flight-vs-bypass',
      permissionMode: 'bypassPermissions',
    }), 'applied');

    // Earlier setMode('auto') resolves later and must NOT overwrite bypassPermissions.
    releaseAutoRpc();
    assert.equal(await slowAutoSwitch, 'applied');

    await turn.requestToolPermission('c-race-bypass', 102);
    assert.equal(turn.getAskCount(), 0, 'stale in-flight setMode must not clobber newer mid-turn bypass');
    assert.deepEqual(turn.getLastResponse(), { outcome: { outcome: 'selected', optionId: 'allow_once' } });

    const result = await turn.finish();
    assert.equal(result.outcome, 'completed');
  } finally {
    await shutdownPersistentRuntimes();
  }
});

test('createAgyAcpTurnHandler ignores pre-turn used=0 usage_update placeholders', () => {
  const seen = [];
  const handler = createAgyAcpTurnHandler({
    emitContextUsage: (u) => seen.push(u),
  });

  handler.handleNotification('session/update', {
    update: { sessionUpdate: 'usage_update', used: 0, size: 1048576 },
  });
  assert.equal(handler.hasContextUsage(), false, 'pre-turn used=0 must not suppress stored DB usage fallback');
  assert.deepEqual(seen, []);

  handler.handleNotification('session/update', {
    update: { sessionUpdate: 'usage_update', used: 12727, size: 1048576 },
  });
  assert.equal(handler.hasContextUsage(), true);
  assert.deepEqual(seen, [
    { used: 12727, size: 1048576 },
  ]);
});

test('AgyAcpClient sets AGY_CLI_DISABLE_AUTO_UPDATE=true and normalizes case variants', () => {
  const callerEnv = { agy_cli_disable_auto_update: '1', HOME: '/tmp/home' };
  const client = new AgyAcpClient({
    bin: '/usr/local/bin/agy',
    cwd: '/tmp',
    env: callerEnv,
  });

  assert.equal(client.env.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');
  assert.equal(client.env.agy_cli_disable_auto_update, undefined);
  assert.equal(callerEnv.agy_cli_disable_auto_update, '1', 'must not mutate caller env');
});

test('manage_task emits each late SQLite receipt before stream end with its original status', async (t) => {
  const { cliHome, db } = taskDatabase(FIRST_SESSION);
  t.after(async () => { await shutdownPersistentRuntimes(); db.close(); });
  const log = t.mock.method(console, 'log', () => {});
  let pendingWrite;
  const client = stubClient({
    async prompt() {
      const insert = db.prepare('INSERT INTO steps VALUES (?, 132, ?, ?, NULL)');
      const notify = (toolCallId, status) => this.onNotification('session/update', {
        sessionId: FIRST_SESSION,
        update: { sessionUpdate: 'tool_call', toolCallId, name: 'manage_task', status, content: [] },
      });
      notify('check', 'completed');
      notify('stop', 'failed');
      notify('check', 'completed');
      insert.run(1, 3, buildStoredToolStepPayload({
        callId: 'check', name: 'manage_task', resultText: 'Job 42 completed',
      }));
      // agy may acknowledge the prompt before the final WAL commit.
      pendingWrite = setTimeout(() => insert.run(2, 4, buildStoredToolStepPayload({
        callId: 'stop', name: 'manage_task', resultText: 'Permission denied',
      })), 0);
      return { stopReason: 'end_turn' };
    },
  });
  const result = await sendMessagePersistent({
    cliHome, sessionId: FIRST_SESSION, cwd: TMP_DIR, runtimeSessionEpoch: 'late-receipts', message: 'check and stop',
  }, { clientFactory: () => client });
  clearTimeout(pendingWrite);
  assert.equal(result.outcome, 'completed');
  const lines = log.mock.calls.map(call => call.arguments[0]);
  const receipts = lines.filter(line => line.includes('"type":"tool_result"'));
  assert.deepEqual(receipts.map(line => JSON.parse(line.slice('[MESSAGE] '.length)).message.content[0]), [
    { type: 'tool_result', tool_use_id: 'check', content: 'Job 42 completed', is_error: false },
    { type: 'tool_result', tool_use_id: 'stop', content: 'Permission denied', is_error: true },
  ]);
  assert.ok(lines.indexOf(receipts.at(-1)) < lines.indexOf('[STREAM_END]'));
});

test('a missing manage_task receipt cannot hold later failures for the rest of a long prompt', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const results = [];
  const stored = new Map();
  const handler = createAgyAcpTurnHandler({
    emitToolUse: () => {},
    emitToolResult: result => results.push(result),
    resolveToolOutput: id => stored.get(id),
  });
  const notify = (toolCallId, status, rawOutput) => handler.handleNotification('session/update', {
    update: { sessionUpdate: 'tool_call', name: 'manage_task', toolCallId, status, rawOutput },
  });
  notify('check', 'completed');
  notify('list', 'completed');
  notify('stop', 'failed', 'Permission denied');
  stored.set('check', 'Running');
  t.mock.timers.tick(100);
  assert.deepEqual(results, [
    { toolUseId: 'check', content: 'Running', isError: false },
    { toolUseId: 'stop', content: 'Permission denied', isError: true },
  ]);
  stored.set('list', 'One job');
  handler.flushUnresolvedTools();
  t.mock.timers.tick(100);
  assert.deepEqual(results.slice(2), [{ toolUseId: 'list', content: 'One job', isError: false }]);
});

test('manage_task keeps late inline output and original error status when the turn is cancelled', () => {
  const results = [];
  const handler = createAgyAcpTurnHandler({
    emitToolUse: () => {},
    emitToolResult: result => results.push(result),
    resolveToolOutput: () => { throw new Error('DB unavailable'); },
  });
  const notify = (toolCallId, status, rawOutput) => handler.handleNotification('session/update', {
    update: { sessionUpdate: 'tool_call_update', name: 'manage_task', toolCallId, status, rawOutput },
  });
  notify('stop', 'failed');
  notify('check', 'completed');
  notify('check', 'completed', 'Done');
  handler.flushUnresolvedTools('cancelled');
  handler.flushUnresolvedTools('cancelled');
  assert.deepEqual(results, [
    { toolUseId: 'stop', content: 'failed', isError: true },
    { toolUseId: 'check', content: 'Done', isError: false },
  ]);
});
