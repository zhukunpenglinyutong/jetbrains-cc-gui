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
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AgyAcpClient,
  buildAgyPromptBlocks,
  extractAgyPermissionInfo,
  mapAgyAcpUsage,
  resolveAgyAcpModeSpec,
  resolveAgyPermissionDecision,
} from './agy-acp-client.js';
import {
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
  if (process.platform === 'win32') {
    const cmd = join(TMP_DIR, name + '.cmd');
    writeFileSync(cmd, `@echo off\r\nnode "${scriptPath}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(TMP_DIR, name);
  writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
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

test('extractAcpToolOutput handles rawOutput strings and ACP content block arrays', () => {
  assert.equal(extractAcpToolOutput({ rawOutput: 'plain out' }), 'plain out');
  assert.equal(
    extractAcpToolOutput({
      content: [{ type: 'content', content: { type: 'text', text: 'from block' } }],
    }),
    'from block',
  );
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
  const requests = [];
  client.request = async (method, params) => {
    requests.push({ method, sessionId: params.sessionId });
    return {};
  };

  assert.equal((await client.ensureSession({ sessionId: SECOND_SESSION })).sessionId, SECOND_SESSION);
  await client.prompt([]);
  assert.deepEqual(requests, [
    { method: 'session/load', sessionId: SECOND_SESSION },
    { method: 'session/prompt', sessionId: SECOND_SESSION },
  ]);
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
    const params = { cwd: TMP_DIR, cliHome: TMP_DIR, runtimeSessionEpoch: 'old-version' };
    const result = await sendMessagePersistent({ ...params, message: 'legacy print works' });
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

test('a model or mode the CLI rejects is reported instead of silently replaced', async () => {
  await shutdownPersistentRuntimes();
  const { factory } = recordingFactory({
    currentModelId: 'gemini-4-neon-high',
    setModel: async () => { throw new Error('Unknown model ID: gemini-3.8-flash-high'); },
    setMode: async () => { throw new Error('Unknown mode: plan'); },
  });
  try {
    const deltas = await captureContentDeltas(() => sendMessagePersistent({
      message: 'hi', cwd: TMP_DIR, runtimeSessionEpoch: 'rejected-model', model: 'gemini-3.8-flash-high', permissionMode: 'plan',
    }, { clientFactory: factory }));
    const notices = deltas.join('');
    assert.match(notices, /Model "gemini-3\.8-flash-high" was not accepted by Antigravity CLI \(Unknown model ID: gemini-3\.8-flash-high\); this turn uses "gemini-4-neon-high"/);
    assert.match(notices, /Mode "plan" was not accepted by Antigravity CLI \(Unknown mode: plan\)/);
  } finally {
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

async function startInFlightTurn({ epoch, permissionMode = 'default', onSetMode = null }) {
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
        return false;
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
    requestToolPermission: (toolCallId, requestId) => serverRequestHandler(
      'session/request_permission',
      {
        toolCall: { toolCallId, name: 'run_command', rawInput: { CommandLine: 'ls' } },
        options: [{ optionId: 'allow_once', kind: 'allow_once' }, { optionId: 'reject_once', kind: 'reject_once' }],
      },
      requestId,
      { respond: (_id, res) => { lastResponse = res; } },
    ),
    finish: async () => {
      resolvePrompt({ stopReason: 'end_turn' });
      return turnPromise;
    },
  };
}

test('setPermissionModePersistent hot-swaps ACP modes and enables mid-turn bypass auto-approve', async () => {
  const turn = await startInFlightTurn({ epoch: 'live-swap', permissionMode: 'default' });
  try {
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
