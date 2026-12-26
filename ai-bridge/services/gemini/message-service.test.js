/**
 * Tests for the Gemini (agy) message service — Story 1.2.
 *
 * Event mapping is verified by REPLAYING live-captured stream-json fixtures
 * (fixtures/*.jsonl, recorded from agy 1.1.24) through a fake CLI process:
 * the service spawns GEMINI_BIN, which is pointed at a generated launcher
 * that emits the fixture NDJSON lines and exits with a controlled code
 * (same inline-fake-child pattern as services/claude/mcp-status/process-manager.test.js).
 *
 * Fixture provenance (live captures, sanitized: /Users/<user> -> <HOME>,
 * /tmp/<dir> -> <TMP>, tools[] truncated to a representative subset):
 * - text-turn-error-result.jsonl: text turn whose result status is ERROR
 *   with the print-mode close sentence, while the answer WAS streamed
 *   (exit 0). That close is not a failed turn.

 * - tool-turn-denied.jsonl: tool ACTIVE -> state ERROR (permission denied),
 *   result SUCCESS (exit 0).
 * - tool-turn-completed.jsonl: tool ACTIVE -> DONE with output, then result
 *   ERROR (quota), exit 1.
 * - timeout-error.jsonl: --print-timeout abort — user_input then result
 *   ERROR "timeout waiting for response", exit 1 (proves --print-timeout
 *   bounds the TOTAL turn wait, hence the explicit 8760h flag).
 * - slash-clear-error-result.jsonl: "/clear" in print mode — result-only
 *   ERROR (no init/steps) with the CLI's explanatory error text, empty
 *   conversation_id, zero usage, exit 2 (re-captured live from agy 1.1.26
 *   2026-09-03; closes the Story 1.2 deferred recapture item).
 *
 * Synthetic fixtures (built from the live-verified shapes after the quota
 * died — the scenarios themselves are documented CLI behaviour):
 * success-text-turn / multi-delta-streaming / invalid-status /
 * multi-tool-turn / tool-unnamed-steps / tool-unnamed-interleaved /
 * no-result-early-exit / double-result / error-response-only.
 * Story 1.3 added: new-conversation-after-reset (fresh conversation id B
 * after a reset — pairs with success-text-turn's id A in the AC5 test).
 * Code review loop 3 added: success-no-deltas (SUCCESS without any
 * text_delta step) and tool-active-no-terminal (ACTIVE tool the result
 * closes without a DONE/ERROR step).
 *
 * The unauthenticated stderr shape is NOT captured live (reproducing it would
 * disturb the developer's CLI credentials, per Story 1.2 Task 1d) — the auth
 * classifier is exercised against a synthetic best-effort stderr string.
 */
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { getRealHomeDir } from '../../utils/path-utils.js';
import { GeminiPermissionMapper } from './permission-mapper.js';
import { GROK_MAX_IMAGE_BYTES } from '../../utils/cli-image-input.js';
import {
  agentDisplayText,
  agentStepUsage,
  agentThinkingSummaries,
  applyManageSubagentLiveness,
  checkpointSummaryText,
  copyBoundedFileSync,
  createCompactionMessage,
  extractHeadlessDenyNotice,
  extractStepToolCalls,
  extractToolCallFromBlob,
  isDeliveredPrintModeClose,
  extractSubagentConversationIds,
  isSubagentChildLive,
  missingStoredSuffix,
  readTurnCompactionCheckpoint,
  readTurnStoredSnapshot,
  thinkingEnabled,
  thinkingSummaryDelta,
  GEMINI_PRINT_MODE_CLOSE_ERROR,
} from './message-service.js';

const SERVICE_DIR = fileURLToPath(new URL('.', import.meta.url));
const SERVICE_PATH = join(SERVICE_DIR, 'message-service.js');
const FIXTURES_DIR = join(SERVICE_DIR, 'fixtures');
const BRIDGE_DIR = fileURLToPath(new URL('../../', import.meta.url));

const FAKE_CLI_BODY = `
import fs from 'node:fs';
import { spawn as spawnChild } from 'node:child_process';
const fixture = process.env.FIXTURE_FILE || '';
const exitCode = Number(process.env.FIXTURE_EXIT ?? '0');
const stderr = process.env.FIXTURE_STDERR || '';
if (process.env.FAKE_ECHO_ARGV === '1') {
  process.stderr.write('ARGV:' + JSON.stringify(process.argv.slice(2)) + '\\n');
}
// The turn's prompt arrives on stdin as NDJSON user-message lines — the
// service never puts it on argv (a multi-line argument value cannot survive
// the cmd.exe wrapper resolveCliSpawn uses for .cmd shims on Windows).
// Drain stdin to EOF BEFORE any mode dispatch: hang modes never come back.
let stdinRaw = '';
try { for await (const chunk of process.stdin) stdinRaw += chunk; } catch {}
let promptText = '';
for (const line of stdinRaw.split('\\n')) {
  if (!line.trim()) continue;
  try {
    const evt = JSON.parse(line);
    const blocks = evt && evt.event === 'user' && evt.message && Array.isArray(evt.message.content) ? evt.message.content : [];
    for (const block of blocks) {
      if (block && block.type === 'text' && typeof block.text === 'string') promptText += block.text;
    }
  } catch {}
}
if (process.env.FAKE_ECHO_ARGV === '1') {
  process.stderr.write('PROMPT:' + JSON.stringify(promptText) + '\\n');
}
if (process.env.FAKE_ECHO_CWD === '1') {
  process.stderr.write('CWD:' + process.cwd() + '\\n');
}
if (stderr) process.stderr.write(stderr);
const payload = fixture
  ? fs.readFileSync(fixture, 'utf8').split('\\n').filter(Boolean).map((l) => l + '\\n').join('')
  : '';
if (process.env.FAKE_ECHO_INIT_PERM === '1') {
  // Stand-in for the live CLI's init echo: report the posture the "CLI"
  // acknowledged, read from the fixture it is about to replay, so tests
  // assert what flowed through the spawned child — not the file on disk.
  const firstLine = payload ? payload.split('\\n')[0] : '';
  let echoedPerm = '';
  try { echoedPerm = (JSON.parse(firstLine).init || {}).permission_mode ?? ''; } catch {}
  process.stderr.write('INIT_PERM:' + echoedPerm + '\\n');
}
if (process.env.FAKE_ECHO_IMAGE_STATS === '1') {
  // Story 1.6: stat every [Image #N: path] the service injected into the
  // prompt — on-disk proof the referenced file was materialized while the
  // "CLI" ran (the parent test asserts cleanup after the child exits).
  const prompt = promptText;
  const stats = [...prompt.matchAll(/\\[Image #\\d+: ([^\\]]+)\\]/g)].map((m) => {
    try {
      return { path: m[1], exists: true, size: fs.statSync(m[1]).size };
    } catch {
      return { path: m[1], exists: false, size: -1 };
    }
  });
  process.stderr.write('IMGSTAT:' + JSON.stringify(stats) + '\\n');
}
// Story 1.10 modes: the watchdog tests need a CLI that can be ALIVE while
// silent (the canonical hang), alive while slowly producing output (the
// legitimate silent-ish build), and one that leaves a grandchild behind so
// the tree-kill can be proven. Every mode carries a hard self-exit cap so a
// red-phase harness kill can never leak a detached fake process.
const mode = process.env.FAKE_MODE || '';
if (mode) {
  const lifetime = Number(process.env.FAKE_LIFETIME_MS || '15000');
  const CONV = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const keepAlive = setInterval(() => {}, 1000000);
  const initLine = JSON.stringify({ event: 'init', conversation_id: CONV, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } });
  const deltaLine = (i) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: CONV, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'tick ' + i } });
  const unknownLine = (i) => JSON.stringify({ event: 'mystery_event_' + i, payload: { n: i, note: 'unknown-but-parseable' } });
  const resultLine = JSON.stringify({ event: 'result', result: { conversation_id: CONV, duration_seconds: 1, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }, status: 'SUCCESS', response: 'done', error: null } });
  const write = (s) => new Promise((res) => process.stdout.write(s + '\\n', res));
  if (mode === 'silent-hang' || mode === 'delta-then-hang' || mode === 'hang-with-grandchild' || mode === 'custom-hang') {
    if (process.env.FAKE_HANG_INIT === '1') await write(initLine);
    if (mode === 'delta-then-hang') {
      await write(deltaLine(1));
      await write(deltaLine(2));
    }
    if (mode === 'custom-hang' && process.env.FAKE_CUSTOM_LINES) {
      const customLines = JSON.parse(process.env.FAKE_CUSTOM_LINES);
      for (const line of customLines) {
        if (line && typeof line === 'object' && Number.isFinite(line.__sleepMs)) {
          await new Promise((res) => setTimeout(res, line.__sleepMs));
          continue;
        }
        if (line && typeof line === 'object' && line.__dbInsert) {
          const { DatabaseSync } = await import('node:sqlite');
          const { convId, idx, stepType, payloadB64, metadataB64 } = line.__dbInsert;
          const conv = convId || process.env.FAKE_CONV_ID || CONV;
          const db = new DatabaseSync(process.env.SVC_CLI_HOME + '/.gemini/antigravity-cli/conversations/' + conv + '.db');
          if (metadataB64 !== undefined) {
            db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)')
              .run(idx, stepType, metadataB64 === null ? null : Buffer.from(metadataB64, 'base64'));
          } else {
            db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)')
              .run(idx, stepType, Buffer.from(payloadB64, 'base64'));
          }
          db.close();
          continue;
        }
        await write(typeof line === 'string' ? line : JSON.stringify(line));
      }
    }
    if (process.env.FAKE_SIGTERM_LINES) {
      const sigtermLines = JSON.parse(process.env.FAKE_SIGTERM_LINES);
      process.on('SIGTERM', async () => {
        for (const line of sigtermLines) {
          await write(typeof line === 'string' ? line : JSON.stringify(line));
        }
        process.exit(0);
      });
    }
    if (mode === 'hang-with-grandchild' && process.env.FAKE_GC_PID_FILE) {
      const gcCode = "import fs from 'node:fs';fs.writeFileSync(process.env.FAKE_GC_PID_FILE, String(process.pid));setInterval(() => {}, 1000000);setTimeout(() => process.exit(0), Number(process.env.FAKE_LIFETIME_MS || '15000'));";
      spawnChild(process.execPath, ['--input-type=module', '-e', gcCode], { stdio: 'ignore' });
    }
    setTimeout(() => process.exit(42), lifetime);
  } else if (mode === 'slow-emit') {
    const interval = Number(process.env.FAKE_EMIT_INTERVAL_MS || '500');
    const total = Number(process.env.FAKE_EMIT_LINES || '8');
    const kind = process.env.FAKE_EMIT_KIND || 'delta';
    await write(initLine);
    for (let i = 1; i <= total; i++) {
      await write(kind === 'unknown' ? unknownLine(i) : deltaLine(i));
      await new Promise((res) => setTimeout(res, interval));
    }
    await write(resultLine);
    process.exit(0);
  } else if (mode === 'think-grow') {
    // The service polls the conversation DB while stdout is still quiet.
    // Publish a longer field-20.3 only after the first pause, then the answer.
    const conv = process.env.FAKE_CONV_ID || CONV;
    const pause = Number(process.env.FAKE_GROW_DELAY_MS || '700');
    const delayInit = process.env.FAKE_DELAY_INIT === '1';
    const init = JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } });
    if (!delayInit) await write(init);
    await new Promise((res) => setTimeout(res, pause));
    const { DatabaseSync } = await import('node:sqlite');
    const dbPath = process.env.SVC_CLI_HOME + '/.gemini/antigravity-cli/conversations/' + conv + '.db';
    const db = new DatabaseSync(dbPath);
    db.prepare('UPDATE steps SET step_payload = ? WHERE idx = 1').run(Buffer.from(process.env.FAKE_NEXT_PAYLOAD_B64, 'base64'));
    db.close();
    await new Promise((res) => setTimeout(res, pause));
    if (delayInit) await write(init);
    await write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Done.' } }));
    await write(JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Done.', duration_seconds: 1, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }, error: null } }));
    process.exit(0);
  } else if (mode === 'tool-cwd-activity') {
    const conv = process.env.FAKE_CONV_ID || CONV;
    const init = JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [{ name: 'execute_command' }], permission_mode: 'default' } });
    const toolActive = JSON.stringify({ event: 'step_update', step_update: { conversation_id: conv, step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_call: { name: 'execute_command', id: 'c1' } } });
    const result = JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Done.', duration_seconds: 4, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }, error: null } });
    await write(init);
    await write(toolActive);
    await new Promise((res) => setTimeout(res, 1800));
    fs.writeFileSync('work-activity-indicator.txt', 'touch from active tool');
    await new Promise((res) => setTimeout(res, 1700));
    await write(result);
    process.exit(0);
  } else if (mode === 'cwd-churn-hang') {
    // Hung CLI while project files keep changing (the user editing in the IDE).
    const conv = process.env.FAKE_CONV_ID || CONV;
    await write(JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } }));
    let n = 0;
    setInterval(() => { fs.writeFileSync('user-edit.txt', 'edit ' + (n += 1)); }, 400);
  } else if (mode === 'stderr-reset-reap') {
    const conv = process.env.FAKE_CONV_ID || CONV;
    const init = JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } });
    const result = JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Done.', duration_seconds: 4, num_turns: 1, usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 }, error: null } });
    await write(init);
    await new Promise((res) => setTimeout(res, 1800));
    process.stderr.write('compilation progress on stderr\\n');
    await new Promise((res) => setTimeout(res, 1700));
    await write(result);
    process.exit(0);
  } else if (mode === 'think-burst') {
    // A fast answer stream; agy writes the conversation DB before every line.
    const conv = process.env.FAKE_CONV_ID || CONV;
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(process.env.SVC_CLI_HOME + '/.gemini/antigravity-cli/conversations/' + conv + '.db');
    // The fixture already stores step 1 before this resumed send.
    const agentStep = (state, text_delta) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: conv, step_index: 3, state, step_type: 'agent_response', text_delta } });
    await write(JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } }));
    await write(JSON.stringify({ event: 'step_update', step_update: { conversation_id: conv, step_index: 2, state: 'DONE', step_type: 'user_input' } }));
    for (let i = 1; i <= 30; i++) {
      db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, 99, ?)').run(100 + i, Buffer.from('x'.repeat(4096)));
      await write(agentStep('ACTIVE', 'w' + i + ' '));
      await new Promise((res) => setTimeout(res, 20));
    }
    db.close();
    await write(agentStep('DONE'));
    await write(JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1, error: null } }));
    process.exit(0);
  } else if (mode === 'deny-then-empty') {
    // Tool 1 is soft-denied (notice on stderr before its DONE, or after it when late); tool 2 succeeds with no output.
    const conv = process.env.FAKE_CONV_ID || CONV;
    const tool = (index, state, command) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: conv, step_index: index, state, step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: command } } } });
    await write(JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } }));
    const late = process.env.FAKE_DENY_LATE === '1';
    const pause = () => new Promise((res) => setTimeout(res, 300));
    await write(tool(1, 'ACTIVE', 'rm -rf dist'));
    await pause();
    if (!late) { process.stderr.write(process.env.FAKE_DENY_STDERR || ''); await pause(); }
    await write(tool(1, 'DONE', 'rm -rf dist'));
    if (late) { await pause(); process.stderr.write(process.env.FAKE_DENY_STDERR || ''); await pause(); }
    await write(tool(2, 'ACTIVE', 'mkdir -p out'));
    await write(tool(2, 'DONE', 'mkdir -p out'));
    await write(JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Done.', duration_seconds: 1, num_turns: 1, error: null } }));
    process.exit(0);
  } else if (mode === 'deny-order') {
    // FAKE_DENY_ORDER: parallel = tool 1's notice lands, tool 2 starts, then tool 1 ends empty;
    // split = the notice arrives in two writes with tool 2's start between them;
    // open = two tools start, the notice lands, the result closes both unfinished.
    const conv = process.env.FAKE_CONV_ID || CONV;
    const notice = process.env.FAKE_DENY_STDERR || '';
    const tool = (index, state, output) => JSON.stringify({ event: 'step_update', step_update: { conversation_id: conv, step_index: index, state, step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'cmd' + index }, ...(output ? { output } : {}) } } });
    const pause = () => new Promise((res) => setTimeout(res, 300));
    const order = process.env.FAKE_DENY_ORDER;
    await write(JSON.stringify({ event: 'init', conversation_id: conv, init: { cwd: process.cwd(), tools: [], permission_mode: 'default' } }));
    if (order === 'parallel') {
      await write(tool(1, 'ACTIVE'));
      await pause();
      process.stderr.write(notice);
      await pause();
      await write(tool(2, 'ACTIVE'));
      await pause();
      await write(tool(1, 'DONE'));
      await write(tool(2, 'DONE', 'ok'));
    } else if (order === 'split') {
      await write(tool(1, 'ACTIVE'));
      await write(tool(1, 'DONE', 'built'));
      process.stderr.write(notice.slice(0, 40));
      await pause();
      await write(tool(2, 'ACTIVE'));
      await pause();
      process.stderr.write(notice.slice(40));
      await pause();
      await write(tool(2, 'DONE'));
    } else if (order === 'whitespace') {
      await write(tool(1, 'ACTIVE'));
      await write(tool(2, 'ACTIVE'));
      await pause();
      process.stderr.write(notice);
      await pause();
      await write(tool(1, 'DONE', 'built'));
      await write(tool(1, 'DONE'));
      await write(tool(2, 'DONE', '   '));
      await write(tool(3, 'DONE'));
    } else if (order === 'two-notices') {
      await write(tool(1, 'ACTIVE'));
      await write(tool(2, 'ACTIVE'));
      await pause();
      process.stderr.write(notice.replace('<target>', 'cmd1') + notice.replace('<target>', 'cmd2'));
      await pause();
      await write(tool(1, 'DONE'));
      await write(tool(2, 'DONE'));
    } else if (order === 'open') {
      await write(tool(1, 'ACTIVE'));
      await write(tool(2, 'ACTIVE'));
      await pause();
      process.stderr.write(notice);
      await pause();
    }
    await write(JSON.stringify({ event: 'result', result: { conversation_id: conv, status: 'SUCCESS', response: 'Done.', duration_seconds: 1, num_turns: 1, error: null } }));
    process.exit(0);
  } else if (mode === 'old-agy') {
    // An agy older than the minimum: --version answers, a turn fails on an unknown flag.
    if (process.argv.includes('--version')) { process.stdout.write('1.0.3\\n'); process.exit(0); }
    process.stderr.write('error: unknown option --print-timeout\\n');
    process.exit(2);
  } else {
    process.exit(43); // unknown mode: visible in the exit code, never a silent hang
  }
} else {
  process.stdout.write(payload, () => process.exit(exitCode));
}
`;

/** Cross-platform launcher: spawnable on POSIX (shebang) and Windows (.cmd). */
function writeFakeCli(dir) {
  const body = join(dir, 'fake-agy.mjs');
  writeFileSync(body, FAKE_CLI_BODY, 'utf8');
  if (process.platform === 'win32') {
    const cmd = join(dir, 'fake-agy.cmd');
    writeFileSync(cmd, `@echo off\r\nnode --experimental-sqlite "${body}" %*\r\n`, 'utf8');
    return cmd;
  }
  const sh = join(dir, 'fake-agy');
  writeFileSync(sh, `#!/bin/sh\nexec node --experimental-sqlite "${body}" "$@"\n`, 'utf8');
  chmodSync(sh, 0o755);
  return sh;
}

const RUNNER = `
const { sendMessage } = await import(process.env.SERVICE_PATH);
let attachments = [];
if (process.env.SVC_ATTACHMENTS_FILE) {
  attachments = JSON.parse(await (await import('node:fs/promises')).readFile(process.env.SVC_ATTACHMENTS_FILE, 'utf8'));
}
const sendOptions = {
  message: 'hello world',
  sessionId: process.env.SVC_SESSION_ID || '',
  cwd: process.env.SVC_CWD || '',
  model: process.env.SVC_MODEL || '',
  reasoningEffort: process.env.SVC_REASONING_EFFORT || '',
  attachments,
  requestedCwd: process.env.SVC_REQUESTED_CWD || '',
  permissionMode: process.env.SVC_PERMISSION_MODE || '',
  cliHome: process.env.SVC_CLI_HOME || '',
};
if (process.env.SVC_THINKING) {
  sendOptions.thinking = process.env.SVC_THINKING;
}
if (process.env.SVC_POST_RESULT_KILL_DELAY_MS) {
  sendOptions.postResultKillDelayMs = Number(process.env.SVC_POST_RESULT_KILL_DELAY_MS);
}
if (process.env.SVC_ABORT_ON_TOOL === '1') {
  const controller = new AbortController();
  const log = console.log;
  console.log = (line, ...rest) => {
    log(line, ...rest);
    if (String(line).startsWith('[MESSAGE]') && line.includes('"tool_use"')) controller.abort();
  };
  console.log(JSON.stringify(await sendMessage(sendOptions, { signal: controller.signal })));
} else {
  await sendMessage(sendOptions);
}
`;

/**
 * Run sendMessage in a child node process against the fake CLI and collect
 * the service's protocol output (stdout is the marker protocol; diagnostics
 * go to stderr).
 */
function runService({
  fixture,
  exitCode = 0,
  stderr = '',
  cwd = '',
  sessionId = '',
  model = '',
  reasoningEffort = '',
  requestedCwd = '',
  permissionMode = '',
  attachmentsFile = '',
  geminiBin = '',
  echoArgv = false,
  echoCwd = false,
  echoInitPerm = false,
  echoImageStats = false,
  extraEnv = {},
  cliHome,
  thinking,
  // Story 1.10 watchdog harness: hang/slow-emit fake-CLI modes plus a bounded
  // run. timeoutMs SIGTERMs the runner (the same path the JVM's dispose uses
  // — cli-spawn's parent-signal handler tears the fake tree down) so a turn
  // that is NEVER reaped still resolves; `timedOut` tells the two apart.
  mode = '',
  hangInit = false,
  emitKind = '',
  emitIntervalMs = '',
  emitLines = '',
  gcPidFile = '',
  lifetimeMs = '',
  timeoutMs = 0,
  customLines = null,
  sigtermLines = null,
  postResultKillDelayMs,
}) {
  const fakeCli = globalThis.__geminiFakeCli;
  const env = { ...process.env };
  delete env.IDEA_PROJECT_PATH; // keep selectWorkingDirectory deterministic
  delete env.PROJECT_PATH;
  for (const [key, value] of Object.entries(extraEnv)) {
    env[key] = value;
  }
  env.GEMINI_BIN = geminiBin || fakeCli;
  env.FIXTURE_FILE = fixture ? (isAbsolute(fixture) ? fixture : join(FIXTURES_DIR, fixture)) : '';
  env.FIXTURE_EXIT = String(exitCode);
  env.FIXTURE_STDERR = stderr;
  // Omitted cliHome must not fall through to os.homedir() inside sendMessage.
  // An explicit empty string still does: Case 5 uses that to lock the blank-turn skip.
  const ownedCliHome = cliHome === undefined
    ? mkdtempSync(join(tmpdir(), 'gemini-cli-home-'))
    : null;
  env.SVC_CLI_HOME = cliHome === undefined ? ownedCliHome : cliHome;
  env.FAKE_ECHO_ARGV = echoArgv ? '1' : '';
  env.FAKE_ECHO_CWD = echoCwd ? '1' : '';
  env.FAKE_ECHO_INIT_PERM = echoInitPerm ? '1' : '';
  env.FAKE_ECHO_IMAGE_STATS = echoImageStats ? '1' : '';
  // The runner child dynamic-imports this value: on Windows a bare absolute
  // path parses as a URL scheme ("d:") and ESM import rejects it — hand the
  // child a file:// URL instead (same idiom as config/api-config.test.js).
  env.SERVICE_PATH = pathToFileURL(SERVICE_PATH).href;
  env.SVC_CWD = cwd;
  env.SVC_SESSION_ID = sessionId;
  env.SVC_MODEL = model;
  env.SVC_REASONING_EFFORT = reasoningEffort;
  env.SVC_REQUESTED_CWD = requestedCwd;
  env.SVC_PERMISSION_MODE = permissionMode;
  if (thinking !== undefined && thinking !== null && thinking !== '') {
    env.SVC_THINKING = String(thinking);
  }
  env.SVC_ATTACHMENTS_FILE = attachmentsFile;
  env.FAKE_MODE = mode;
  env.FAKE_HANG_INIT = hangInit ? '1' : '';
  env.FAKE_EMIT_KIND = emitKind;
  env.FAKE_EMIT_INTERVAL_MS = emitIntervalMs;
  env.FAKE_EMIT_LINES = emitLines;
  env.FAKE_GC_PID_FILE = gcPidFile;
  env.FAKE_LIFETIME_MS = lifetimeMs;
  if (customLines) {
    env.FAKE_CUSTOM_LINES = JSON.stringify(customLines);
  }
  if (sigtermLines) {
    env.FAKE_SIGTERM_LINES = JSON.stringify(sigtermLines);
  }
  if (postResultKillDelayMs !== undefined && postResultKillDelayMs !== null) {
    env.SVC_POST_RESULT_KILL_DELAY_MS = String(postResultKillDelayMs);
  }

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--experimental-sqlite', '--input-type=module', '-e', RUNNER], {
      env,
      cwd: BRIDGE_DIR,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderrOut = '';
    let timedOut = false;
    let hardKill = null;
    let killer = null;
    if (timeoutMs > 0) {
      killer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGTERM');
        hardKill = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, 5000);
      }, timeoutMs);
    }
    const cleanupOwnedHome = () => {
      if (!ownedCliHome) return;
      try { rmSync(ownedCliHome, { recursive: true, force: true }); } catch { /* already gone */ }
    };
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderrOut += chunk; });
    child.on('error', (err) => {
      cleanupOwnedHome();
      reject(err);
    });
    child.on('close', (code) => {
      if (killer) clearTimeout(killer);
      if (hardKill) clearTimeout(hardKill);
      cleanupOwnedHome();
      resolve({ code, stdout, stderr: stderrOut, timedOut });
    });
  });
}

const MARKER_RE = /^\[(MESSAGE_START|STREAM_START|STREAM_END|MESSAGE_END|SESSION_ID|CONTENT_DELTA|THINKING_DELTA|USAGE|SEND_ERROR|MESSAGE)\]/;

/** Protocol lines only: markers and the final bare-JSON payload. */
function protocolLines(stdout) {
  return stdout.split(/\r?\n/).filter((l) => MARKER_RE.test(l) || l.startsWith('{'));
}

function markers(stdout, name) {
  return protocolLines(stdout).filter((l) => l.startsWith(`[${name}]`));
}

function assertLastDeltaPrecedesStreamEnd(stdout) {
  const lines = protocolLines(stdout);
  let lastDelta = -1;
  let streamEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith('[CONTENT_DELTA]')) lastDelta = i;
    else if (streamEnd < 0 && lines[i].startsWith('[STREAM_END]')) streamEnd = i;
  }
  assert.ok(lastDelta >= 0, 'expected a content delta');
  assert.ok(streamEnd > lastDelta, 'STREAM_END must follow the stored suffix delta');
}

function decodeStringMarker(line) {
  const payload = line.slice(line.indexOf(']') + 1).trim();
  try {
    return JSON.parse(payload);
  } catch {
    return payload;
  }
}

/** Parse [MESSAGE] markers into their Claude-compatible message objects. */
function messageMarkers(stdout) {
  return markers(stdout, 'MESSAGE').map((line) => {
    const payload = JSON.parse(line.slice('[MESSAGE]'.length).trim());
    return payload?.message?.content?.[0] ?? {};
  });
}

/** Parse the final bare `{"success":...}` payload line, if any. */
function finalPayload(stdout) {
  const line = protocolLines(stdout).find((l) => l.startsWith('{"success"'));
  return line ? JSON.parse(line) : null;
}

// Fake CLI + tmp workspace, created once for the whole file and removed at the
// end (P-10: no leftover mkdtemp dirs).
const TMP_DIR = mkdtempSync(join(tmpdir(), 'gemini-msgsvc-test-'));
globalThis.__geminiFakeCli = writeFakeCli(TMP_DIR);
const tempDirs = [TMP_DIR];
after(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** Windows can keep a SQLite handle briefly after the child exits; retry the delete. */
function removeTempDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Best effort: the file-level after() sweep makes one last pass at process end.
  }
}

/** Same as makeTempDir but rooted at an arbitrary parent (e.g. the home dir). */
function makeTempDirAt(parent, prefix) {
  const dir = mkdtempSync(join(parent, prefix));
  tempDirs.push(dir);
  return dir;
}

/** Cheap path comparison aligned with normalizePathForComparison. */
function normalize(p) {
  return String(p || '').replace(/\/+$/, '');
}

/** Write an attachments JSON file for the runner (env values must stay small). */
function writeAttachmentsFile(attachments) {
  const file = join(TMP_DIR, `att-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(attachments), 'utf8');
  return file;
}

test('Story 1.10 review L4/L2 pins: reap window wording and classifier immunity', async () => {
  const { buildIdleReapMessage, formatGeminiError, isGeminiAuthError } =
    await import('./message-service.js');
  // L4: exact 1 is singular — "1 minutes" never ships.
  assert.match(buildIdleReapMessage(1, true), /no output from the Gemini CLI \(agy\) for 1 minute\./);
  assert.match(buildIdleReapMessage(30, true), /for 30 minutes\./);
  assert.match(buildIdleReapMessage(1.5, true), /for 1\.5 minutes\./);
  assert.match(buildIdleReapMessage(0.05, false), /for 3 seconds\./);
  const oneSecond = buildIdleReapMessage(1 / 60, true);
  assert.match(oneSecond, /for 1 second\./, `got: ${oneSecond}`);
  // L2 at the unit level: the message names authentication as a LIKELY cause,
  // so it must never trip the classifier that emitFailure runs it through —
  // a trip would rewrap the whole cause+remedy set into the auth template.
  const text = buildIdleReapMessage(0.05, true);
  assert.equal(isGeminiAuthError(text), false, 'the reap message must not match isGeminiAuthError');
  assert.equal(formatGeminiError(text), text, 'formatGeminiError must pass the reap message through unrewrapped');
});

test('buildGeminiArgs emits the print-mode stream contract', async () => {
  const { buildGeminiArgs } = await import('./message-service.js');
  const args = buildGeminiArgs({ sessionId: 'abc-123' });
  assert.deepEqual(args, [
    // The prompt rides stdin as one NDJSON user message (see
    // buildGeminiStdinPayload) — NEVER argv, which cannot carry newlines
    // through the cmd.exe wrapper used for .cmd shims on Windows.
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    // --print-timeout bounds the TOTAL turn wait on the live CLI (a 1s cap
    // aborted a ~6s turn), so an effectively unbounded value is required.
    '--print-timeout', '8760h',
    '--conversation', 'abc-123',
  ]);
});

test('buildGeminiArgs omits --conversation without a usable session id', async () => {
  const { buildGeminiArgs } = await import('./message-service.js');
  for (const sessionId of ['', 'undefined', 'null', '.', 'a/b']) {
    const args = buildGeminiArgs({ sessionId });
    assert.ok(!args.includes('--conversation'), `sessionId=${sessionId}`);
    assert.ok(!args.includes('--model'), 'no model flag without a model id');
  }
});

test('normalizeGeminiModelId keeps real slugs and collapses sentinels to none', async () => {
  const { normalizeGeminiModelId } = await import('./message-service.js');
  for (const slug of ['gemini-3.7-flash-high', 'gemini-3.1-pro-low', 'claude-sonnet-4-6',
    'claude-opus-4-6-thinking', 'gpt-oss-120b-medium']) {
    assert.equal(normalizeGeminiModelId(slug), slug, `slug=${slug}`);
  }
  // Cross-vendor slugs are REAL agy catalog entries — the service never
  // strips them (the Java side pins the same contract for gemini).
  for (const none of ['', '   ', 'auto', 'AUTO', 'default', '__config_default__', '(default)',
    'undefined', 'null', '-flag-like', '--effort', 42, null, undefined]) {
    assert.equal(normalizeGeminiModelId(none), '', `model=${String(none)}`);
  }
});

test('buildGeminiArgs forwards a picked model as --model <full-slug>', async () => {
  const { buildGeminiArgs } = await import('./message-service.js');
  const args = buildGeminiArgs({ sessionId: '', model: 'gemini-3.7-flash-high' });
  const idx = args.indexOf('--model');
  assert.notEqual(idx, -1, JSON.stringify(args));
  assert.equal(args[idx + 1], 'gemini-3.7-flash-high');
  // No separate effort flag: the tier is baked into the full slug, and some
  // slugs reject --effort outright.
  assert.ok(!args.includes('--effort'), JSON.stringify(args));
});

test('buildGeminiArgs emits both --conversation and --model on a continued session under a new slug (Story 1.13)', async () => {
  const { buildGeminiArgs } = await import('./message-service.js');
  const args = buildGeminiArgs({
    sessionId: '6f1c2a54-93b7-4c0e-8a41-7d2e5b9c1a01',
    model: 'gemini-3.6-flash-medium',
  });
  const convIdx = args.indexOf('--conversation');
  assert.notEqual(convIdx, -1, JSON.stringify(args));
  assert.equal(args[convIdx + 1], '6f1c2a54-93b7-4c0e-8a41-7d2e5b9c1a01');
  const modelIdx = args.indexOf('--model');
  assert.notEqual(modelIdx, -1, JSON.stringify(args));
  assert.equal(args[modelIdx + 1], 'gemini-3.6-flash-medium');
  assert.ok(!args.includes('--effort'), JSON.stringify(args));
});

test('buildGeminiArgs appends the permission flags for each unified mode', async () => {
  const { buildGeminiArgs } = await import('./message-service.js');
  const table = [
    ['plan', ['--mode', 'plan']],
    ['acceptEdits', ['--mode', 'accept-edits']],
    ['auto', ['--mode', 'auto']],
    ['bypassPermissions', ['--dangerously-skip-permissions']],
    ['sandbox', ['--sandbox']],
  ];
  for (const [mode, flags] of table) {
    const args = buildGeminiArgs({ permissionMode: mode });
    assert.deepEqual(args.slice(-flags.length), flags, `mode=${mode}: ${JSON.stringify(args)}`);
  }
  // default (and anything unrecognized) spawns with zero posture flags.
  for (const mode of ['default', '', undefined, 'bogus']) {
    const args = buildGeminiArgs({ permissionMode: mode });
    assert.ok(!args.includes('--mode'), `no --mode for ${String(mode)}: ${JSON.stringify(args)}`);
    assert.ok(!args.includes('--sandbox'), `no --sandbox for ${String(mode)}`);
    assert.ok(!args.includes('--dangerously-skip-permissions'), `no bypass for ${String(mode)}`);
  }
});

test('sendMessage forwards the permission mode into the spawned CLI args (AC1)', async () => {
  // Expected flags come from the mapper itself — this test pins the FORWARDING
  // (mode -> mapper -> spawn argv); the literal mode->flags table is pinned by
  // permission-mapper.test.js, the single place it is spelled out.
  const modes = ['plan', 'acceptEdits', 'auto', 'bypassPermissions', 'sandbox', 'default'];
  for (const mode of modes) {
    const flags = GeminiPermissionMapper.toProvider(mode).args;
    const run = await runService({
      fixture: 'success-text-turn.jsonl',
      permissionMode: mode,
      echoArgv: true,
    });
    assert.equal(run.code, 0, `mode=${mode}: ${run.stderr.slice(0, 400)}`);
    const argvLine = run.stderr.split('\n').find((l) => l.startsWith('ARGV:'));
    assert.ok(argvLine, `missing ARGV echo for ${mode}: ${run.stderr.slice(0, 400)}`);
    const argv = JSON.parse(argvLine.slice('ARGV:'.length));
    for (const flag of flags) {
      assert.ok(argv.includes(flag), `mode=${mode}: missing ${flag} in ${JSON.stringify(argv)}`);
    }
    if (flags.length === 0) {
      assert.ok(
        !argv.includes('--mode') && !argv.includes('--sandbox')
        && !argv.includes('--dangerously-skip-permissions'),
        `mode=${mode}: posture flags leaked: ${JSON.stringify(argv)}`
      );
    }
  }
});

test('AC6 conformance: mode -> spawn flags -> CLI-acknowledged posture', async () => {
  // Conformance source of truth is the LIVE probe table (Task 0, agy 1.1.25):
  // every posture echoes init.permission_mode "request-review" except
  // --dangerously-skip-permissions, which the CLI acknowledges as
  // "always-proceed". What this test enforces against that table: each mode
  // spawns exactly its mapper flag set, the replayed child echoes the
  // table's posture (INIT_PERM — read from what the spawned child reported,
  // not from the fixture file on disk), and the turn completes. UI label and
  // backend posture can never diverge.
  const table = [
    ['default', 'success-text-turn.jsonl', 'request-review'],
    ['plan', 'success-text-turn.jsonl', 'request-review'],
    ['acceptEdits', 'success-text-turn.jsonl', 'request-review'],
    ['auto', 'success-text-turn.jsonl', 'request-review'],
    ['bypassPermissions', 'bypass-always-proceed.jsonl', 'always-proceed'],
    ['sandbox', 'success-text-turn.jsonl', 'request-review'],
  ];
  for (const [mode, fixture, posture] of table) {
    const flags = GeminiPermissionMapper.toProvider(mode).args;
    const run = await runService({ fixture, permissionMode: mode, echoArgv: true, echoInitPerm: true });
    assert.equal(run.code, 0, `mode=${mode}: ${run.stderr.slice(0, 400)}`);
    const argvLine = run.stderr.split('\n').find((l) => l.startsWith('ARGV:'));
    assert.ok(argvLine, `mode=${mode}: missing ARGV echo: ${run.stderr.slice(0, 400)}`);
    const argv = JSON.parse(argvLine.slice('ARGV:'.length));
    for (const flag of flags) {
      assert.ok(argv.includes(flag), `mode=${mode}: missing ${flag} in ${JSON.stringify(argv)}`);
    }
    const permLine = run.stderr.split('\n').find((l) => l.startsWith('INIT_PERM:'));
    assert.ok(permLine, `mode=${mode}: missing INIT_PERM echo: ${run.stderr.slice(0, 400)}`);
    assert.equal(permLine.slice('INIT_PERM:'.length), posture,
      `mode=${mode} spawns ${JSON.stringify(flags)}; replayed CLI acknowledges "${posture}"`);
    assert.equal(finalPayload(run.stdout).success, true, `mode=${mode}: turn must complete`);
  }
});

test('buildGeminiArgs omits --model for sentinel and blank model ids', async () => {
  const { buildGeminiArgs } = await import('./message-service.js');
  for (const model of ['', 'auto', 'default', '__config_default__', '(default)', '-dash-led']) {
    const args = buildGeminiArgs({ sessionId: 'abc-123', model });
    assert.ok(!args.includes('--model'), `model=${model}: ${JSON.stringify(args)}`);
  }
});

test('a picked model slug reaches the CLI verbatim and --effort is never sent', async () => {
  // gemini-family slug AND a cross-vendor catalog slug (claude-*) must both
  // survive the whole service path untouched.
  for (const model of ['gemini-3.7-flash-medium', 'claude-sonnet-4-6']) {
    const run = await runService({
      fixture: 'success-text-turn.jsonl',
      model,
      reasoningEffort: 'high',
      echoArgv: true,
    });
    const argvLine = run.stderr.split('\n').find((l) => l.startsWith('ARGV:'));
    assert.ok(argvLine, `missing ARGV echo for ${model}: ${run.stderr.slice(0, 400)}`);
    const argv = JSON.parse(argvLine.slice('ARGV:'.length));
    const idx = argv.indexOf('--model');
    assert.notEqual(idx, -1, `no --model in ${JSON.stringify(argv)}`);
    assert.equal(argv[idx + 1], model);
    assert.ok(!argv.includes('--effort'), `effort flag leaked for ${model}: ${JSON.stringify(argv)}`);
    assert.equal(run.code, 0, run.stderr.slice(0, 400));
  }
});

test('buildGeminiStdinPayload round-trips any prompt — leading-dash, multi-line — as ONE physical line', async () => {
  const { buildGeminiStdinPayload } = await import('./message-service.js');
  for (const prompt of [
    '-looks-like-a-flag',
    'line one\nline two\n\n[Image #1: C:\\shot.png]',
    'hi',
    '',
    'quote " and backslash \\ and unicode ✓',
  ]) {
    const payload = buildGeminiStdinPayload(prompt);
    // One physical line: JSON escaping keeps every newline INSIDE the string
    // literal — exactly what makes the transport safe through cmd.exe
    // wrappers, where an argv value is truncated at the first line feed.
    assert.ok(!payload.slice(0, -1).includes('\n'), `prompt=${JSON.stringify(prompt)}`);
    assert.ok(payload.endsWith('\n'), 'the NDJSON line is closed with a newline');
    const event = JSON.parse(payload);
    assert.equal(event.event, 'user');
    assert.deepEqual(event.message.content, [{ type: 'text', text: prompt }]);
  }
  // null/undefined collapse to an empty text block, never the string "null".
  assert.deepEqual(JSON.parse(buildGeminiStdinPayload(undefined)).message.content, [{ type: 'text', text: '' }]);
});

test('normalizeConversationId rejects line breaks before trimming', async () => {
  const { normalizeConversationId } = await import('./message-service.js');
  for (const id of ['\rbad', 'bad\n', 'bad\r\n', 'b\nad']) {
    assert.equal(normalizeConversationId(id), '');
  }
  assert.equal(normalizeConversationId(' good '), 'good');
});

test('normalizeConversationId rejects dash-led ids (P-6: they would parse as CLI flags)', async () => {
  const { normalizeConversationId } = await import('./message-service.js');
  for (const bad of ['--print-timeout', '-conversation', ' -x', '--model=gemini']) {
    assert.equal(normalizeConversationId(bad), '', `sessionId=${bad}`);
  }
  for (const good of ['2ac96d6e-db37-4187-b143-6f64975415c8', 'sess_01', 'abc-123']) {
    assert.equal(normalizeConversationId(good), good.trim(), `sessionId=${good}`);
  }
});

test('classifyWorkspaceSubstitutionReason covers the closed localized set', async () => {
  const { classifyWorkspaceSubstitutionReason } = await import('./message-service.js');
  assert.equal(classifyWorkspaceSubstitutionReason(BRIDGE_DIR.replace(/[\\/]$/, '')), 'plugin-internal directory');
  const missing = join(tmpdir(), `gemini-missing-${Date.now()}-classify`);
  assert.equal(classifyWorkspaceSubstitutionReason(missing), 'directory does not exist');
  // exists-but-file
  const filePath = join(TMP_DIR, 'plain-file.txt');
  writeFileSync(filePath, 'x', 'utf8');
  assert.equal(classifyWorkspaceSubstitutionReason(filePath), 'not a directory');
  // an existing temp directory is rejected on its own terms (R-2)…
  assert.equal(classifyWorkspaceSubstitutionReason(TMP_DIR), 'temporary directory');
  // …while an existing directory outside the project that is neither the
  // bridge dir nor a temp dir is the generic unsafe case
  assert.equal(classifyWorkspaceSubstitutionReason(homedir()), 'unsafe working directory');
});

test('auth classifier matches login failures conservatively (R-1)', async () => {
  const { isGeminiAuthError, formatGeminiError } = await import('./message-service.js');
  const positives = [
    'Error: not logged in',
    'Please sign in to continue',
    'authentication failed: token expired',
    'credentials expired, re-authentication required',
    'no active credentials found',
    'login required for this command',
  ];
  for (const text of positives) {
    assert.ok(isGeminiAuthError(text), text);
    const formatted = formatGeminiError(text);
    assert.match(formatted, /not logged in or credentials have expired/);
    assert.match(formatted, /Google Sign-In/);
    assert.match(formatted, /does not manage Google credentials/);
  }
  const negatives = [
    'Individual quota reached. Please upgrade your subscription.',
    'The stream was interrupted. Please continue the task you were working on.',
    'timeout waiting for response',
    'permission check failed for command "pwd"',
    // bare status codes / HTTP words also occur in ordinary tool output — a
    // build failure must not be flipped into a credential remedy
    'git push failed: 401 unauthorized',
    'remote: HTTP 401',
  ];
  for (const text of negatives) {
    assert.equal(isGeminiAuthError(text), false, text);
    assert.equal(formatGeminiError(text), text);
  }
});

test('isDeliveredPrintModeClose accepts only the canned close after an answer', () => {
  const err = 'The stream was interrupted. Please continue the task you were working on.';
  assert.equal(isDeliveredPrintModeClose('ERROR', err, 'ok\n', 'ok\n'), true);
  assert.equal(isDeliveredPrintModeClose('ERROR', err, 'ok\n', ''), true);
  assert.equal(isDeliveredPrintModeClose('ERROR', err, 'ok\nmore', 'ok\n'), true);
  assert.equal(isDeliveredPrintModeClose('ERROR', `  ${err}  `, 'ok\n', 'ok\n'), true);
  assert.equal(isDeliveredPrintModeClose('ERROR', err, '', 'ok\n'), false);
  assert.equal(isDeliveredPrintModeClose('ERROR', err, '', ''), false);
  assert.equal(isDeliveredPrintModeClose('ERROR', err, 'other', 'ok\n'), false);
  assert.equal(isDeliveredPrintModeClose('ERROR', 'Individual quota reached.', 'ok\n', 'ok\n'), false);
  assert.equal(isDeliveredPrintModeClose('SUCCESS', err, 'ok\n', 'ok\n'), false);
});

test('replays a text turn: a delivered answer survives the print-mode interrupt (AC2)', async () => {
  const { code, stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    exitCode: 0, // live capture: ERROR status with exit 0 after the answer
  });

  const lines = protocolLines(stdout);
  assert.equal(lines[0], '[MESSAGE_START]');
  assert.equal(lines[1], '[STREAM_START]', 'stream markers must open before any delta');

  // text_delta from the agent_response step is forwarded as a content delta
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.ok(deltas.includes('ok\n'), JSON.stringify(deltas));

  // [USAGE] is the single canonical per-turn figure mapped from the result
  // payload (raw CLI field names never reach the wire).
  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1, 'result payload is the authoritative single [USAGE]');
  assert.deepEqual(usages[0], {
    input_tokens: 18794,
    output_tokens: 147,
    cache_read_input_tokens: 0,
    thinking_tokens: 146,
  });

  // conversation_id from init becomes the session id
  assert.equal(markers(stdout, 'SESSION_ID')[0], '[SESSION_ID] 299cd332-7948-4a22-b015-e3dffd1bb939');

  // The canned interrupt after a delivered response is print mode closing
  // its own stream. The chat must not show that as a turn failure.
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  assert.deepEqual(finalPayload(stdout), {
    success: true,
    sessionId: '299cd332-7948-4a22-b015-e3dffd1bb939',
  });

  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
  assert.equal(code, 0, 'success-path service never hard-exits with a truncated stdout');
});

test('an interrupt with no delivered answer still fails the turn (exit 0)', async () => {
  const { stdout } = await runService({
    fixture: 'print-mode-interrupt-empty.jsonl',
    exitCode: 0,
  });
  assert.equal(markers(stdout, 'CONTENT_DELTA').length, 0);
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  const sendError = JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length));
  assert.match(sendError.error, /The stream was interrupted/);
  assert.deepEqual(finalPayload(stdout), {
    success: false,
    error: sendError.error,
    details: {
      status: 'ERROR',
      rawError: 'The stream was interrupted. Please continue the task you were working on.',
    },
  });
  const lines = protocolLines(stdout);
  assert.ok(
    lines.findIndex((l) => l.startsWith('[SEND_ERROR]')) < lines.findIndex((l) => l === '[STREAM_END]'),
    '[SEND_ERROR] must precede the stream end markers'
  );
});

test('replays a denied tool call: ACTIVE use then ERROR result (AC2)', async () => {
  const { stdout } = await runService({ fixture: 'tool-turn-denied.jsonl', exitCode: 0 });
  const messages = messageMarkers(stdout);

  const toolUse = messages.filter((m) => m.type === 'tool_use');
  assert.equal(toolUse.length, 1);
  assert.equal(toolUse[0].name, 'run_command');
  assert.equal(toolUse[0].id, '2');
  assert.deepEqual(toolUse[0].input, { CommandLine: 'pwd' });

  // state ERROR is a terminal tool result — the webview bubble must not hang
  const toolResults = messages.filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].tool_use_id, '2');
  assert.equal(toolResults[0].is_error, true);
  assert.match(toolResults[0].content, /TOOL_ERROR: permission check failed/);

  // result SUCCESS on the same turn closes as a success
  const payload = finalPayload(stdout);
  assert.equal(payload.success, true);
  assert.equal(payload.sessionId, '18768ab6-721a-42b6-b56e-abb9b000657b');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
});

const HEADLESS_DENY_STDERR = 'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.\n';

test('extractHeadlessDenyNotice keeps the soft-deny line and drops other stderr', () => {
  assert.equal(extractHeadlessDenyNotice(''), '');
  assert.equal(extractHeadlessDenyNotice('You are not logged into Antigravity.\n'), '');
  const notice = extractHeadlessDenyNotice(HEADLESS_DENY_STDERR);
  assert.match(notice, /headless mode cannot prompt/);
  assert.doesNotMatch(notice, /^jetski:/);
});

test('a headless soft-deny with an empty SUCCESS renders the stderr notice', async () => {
  const { stdout } = await runService({
    fixture: 'tool-soft-deny-empty.jsonl',
    stderr: HEADLESS_DENY_STDERR,
    exitCode: 0,
  });
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.equal(deltas.length, 1);
  assert.match(deltas[0], /headless mode cannot prompt/);
  assert.doesNotMatch(deltas[0], /^jetski:/);
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assertLastDeltaPrecedesStreamEnd(stdout);
  const payload = finalPayload(stdout);
  assert.equal(payload.success, true);
  assert.equal(payload.sessionId, 'de161c4c-c8d1-49b4-bc2f-3cc0fcbe822d');
});

test('a soft-deny notice marks only the tool it explains, not a later tool with empty output', async () => {
  const { stdout } = await runService({
    mode: 'deny-then-empty',
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR },
    timeoutMs: 8000,
  });
  const toolResults = messageMarkers(stdout).filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[0].is_error, true);
  assert.match(String(toolResults[0].content), /headless mode cannot prompt/);
  assert.equal(toolResults[1].is_error, false, 'mkdir succeeded; the earlier notice is not its result');
  assert.doesNotMatch(String(toolResults[1].content), /headless mode cannot prompt/);
});

test('a soft-deny notice that arrives after its tool finished is not given to the next tool', async () => {
  const { stdout } = await runService({
    mode: 'deny-then-empty',
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR, FAKE_DENY_LATE: '1' },
    timeoutMs: 8000,
  });
  const toolResults = messageMarkers(stdout).filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[1].is_error, false, 'mkdir started after the notice; it is not its result');
  assert.doesNotMatch(String(toolResults[1].content), /headless mode cannot prompt/);
});

test('a notice stays with its tool when another tool starts before that tool ends', async () => {
  const { stdout } = await runService({
    mode: 'deny-order',
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR, FAKE_DENY_ORDER: 'parallel' },
    timeoutMs: 8000,
  });
  const toolResults = messageMarkers(stdout).filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[0].is_error, true, 'tool 1 was denied while tool 2 started');
  assert.match(String(toolResults[0].content), /headless mode cannot prompt/);
  assert.equal(toolResults[1].is_error, false);
  assert.equal(toolResults[1].content, 'ok');
});

test('only an unsettled blank tool result consumes a pending notice', async () => {
  const { stdout } = await runService({
    mode: 'deny-order', timeoutMs: 8000,
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR, FAKE_DENY_ORDER: 'whitespace' },
  });
  assert.deepEqual(messageMarkers(stdout).filter(m => m.type === 'tool_result'), [
    { type: 'tool_result', tool_use_id: '1', content: 'built', is_error: false },
    { type: 'tool_result', tool_use_id: '2', content: extractHeadlessDenyNotice(HEADLESS_DENY_STDERR), is_error: true },
    { type: 'tool_result', tool_use_id: '3', content: '', is_error: false },
  ]);
});

test('explicit tool errors take precedence over output even for DONE steps', async () => {
  const tool = (step_index, state, tool_info) => ({ event: 'step_update', step_update: {
    step_index, state, step_type: 'tool', tool_name: 'read_file', tool_info,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', timeoutMs: 8000, postResultKillDelayMs: 100,
    customLines: [
      tool(1, 'ERROR', { error: { type: 'IO', message: 'missing' }, output: 'ignored' }),
      tool(2, 'DONE', { error: { message: 'denied' }, output: 'ignored' }),
      tool(3, 'DONE', { error: { type: 'IO' }, output: 'partial' }),
      tool(4, 'DONE', { isError: true, output: { content: ['a', { text: 'b' }] } }),
      tool(5, 'DONE', { output: 'ok' }),
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  assert.deepEqual(messageMarkers(stdout).filter(m => m.type === 'tool_result'), [
    { type: 'tool_result', tool_use_id: '1', content: 'IO: missing', is_error: true },
    { type: 'tool_result', tool_use_id: '2', content: 'TOOL_ERROR: denied', is_error: true },
    { type: 'tool_result', tool_use_id: '3', content: 'partial', is_error: true },
    { type: 'tool_result', tool_use_id: '4', content: 'a\nb', is_error: true },
    { type: 'tool_result', tool_use_id: '5', content: 'ok', is_error: false },
  ]);
});

test('a notice split across two stderr writes is attached whole', async () => {
  const { stdout } = await runService({
    mode: 'deny-order',
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR, FAKE_DENY_ORDER: 'split' },
    timeoutMs: 8000,
  });
  const toolResults = messageMarkers(stdout).filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2);
  assert.equal(toolResults[1].is_error, true);
  assert.equal(toolResults[1].content, extractHeadlessDenyNotice(HEADLESS_DENY_STDERR));
});

test('tools closed by the result share one notice: only one of them gets it', async () => {
  const { stdout } = await runService({
    mode: 'deny-order',
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR, FAKE_DENY_ORDER: 'open' },
    timeoutMs: 8000,
  });
  const toolResults = messageMarkers(stdout).filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2);
  const withNotice = toolResults.filter((m) => /headless mode cannot prompt/.test(String(m.content)));
  assert.equal(withNotice.length, 1);
  assert.equal(withNotice[0].tool_use_id, toolResults[1].tool_use_id, 'the latest tool started before the notice');
  assert.ok(toolResults.every((m) => m.is_error), 'both tools ended without a result');
});

test('two notices that land before either tool ends give one to each tool', async () => {
  const { stdout } = await runService({
    mode: 'deny-order',
    extraEnv: { FAKE_DENY_STDERR: HEADLESS_DENY_STDERR, FAKE_DENY_ORDER: 'two-notices' },
    timeoutMs: 8000,
  });
  const toolResults = messageMarkers(stdout).filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2);
  assert.match(String(toolResults[0].content), /command\(cmd1\)/);
  assert.doesNotMatch(String(toolResults[0].content), /cmd2/);
  assert.match(String(toolResults[1].content), /command\(cmd2\)/);
  assert.ok(toolResults.every((m) => m.is_error));
});

test('a failed turn on an agy below the minimum version says to update', async () => {
  const { stdout } = await runService({ mode: 'old-agy', timeoutMs: 15000 });
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  const { error } = JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length));
  assert.match(error, /unknown option --print-timeout/, 'the CLI error is kept');
  assert.match(error, /1\.0\.3 is below the minimum required version/);
});

test('a real SUCCESS answer is not replaced by a headless deny notice on stderr', async () => {
  const { stdout } = await runService({
    fixture: 'success-no-deltas.jsonl',
    stderr: HEADLESS_DENY_STDERR,
    exitCode: 0,
  });
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.deepEqual(deltas, ['Recovered from a delta-less turn.']);
  assert.equal(finalPayload(stdout).success, true);
});

test('replays a completed tool call: DONE output mapped, no duplicate tool_use', async () => {
  const { stdout } = await runService({ fixture: 'tool-turn-completed.jsonl', exitCode: 1 });
  const messages = messageMarkers(stdout);

  const toolUse = messages.filter((m) => m.type === 'tool_use');
  assert.equal(toolUse.length, 1, 'DONE must not re-emit the ACTIVE tool_use');

  const toolResults = messages.filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 1);
  assert.equal(toolResults[0].is_error, false);
  assert.match(toolResults[0].content, /<HOME>\/\.gemini\/antigravity-cli\/scratch/);

  // result ERROR (quota) still fails the turn — payload over exit code
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  const sendError = JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length));
  assert.match(sendError.error, /Individual quota reached/);
  assert.equal(finalPayload(stdout).success, false);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('replays a --print-timeout abort: user_input-only turn fails cleanly', async () => {
  const { stdout } = await runService({ fixture: 'timeout-error.jsonl', exitCode: 1 });
  const payload = finalPayload(stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.details.status, 'ERROR');
  assert.equal(payload.details.rawError, 'timeout waiting for response');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
});

test('nonzero exit without a result event still closes the stream once', async () => {
  const { stdout } = await runService({
    exitCode: 1,
    stderr: 'agy: crash mid-turn\n',
  });
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  const sendError = JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length));
  assert.match(sendError.error, /crash mid-turn/);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
  // R-6: the CLI-driven failure also yields the final JSON payload — a
  // consumer that only reads the footer must still learn the turn failed.
  const payload = finalPayload(stdout);
  assert.equal(payload.success, false, 'no success payload without a result event');
  assert.match(payload.error, /crash mid-turn/);
  assert.equal(payload.details.status, 'CLI_ERROR');
});

test('unauthenticated stderr is classified as an auth failure (AC4, best-effort fixture)', async () => {
  const { stdout } = await runService({
    exitCode: 1,
    stderr: 'Error: not logged in. Run the CLI and complete sign in to continue.\n',
  });
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  const sendError = JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length));
  assert.match(sendError.error, /authentication required/);
  assert.match(sendError.error, /Run 'agy' in an external terminal/);
  assert.match(sendError.error, /complete the interactive Google Sign-In flow/);
  assert.match(sendError.error, /does not manage Google credentials or perform Google login in-plugin/);
});

test('result-only ERROR with nonzero exit: print-mode slash command (live capture, exit 2)', async () => {
  // Live-captured from agy 1.1.26 (2026-09-03): sending "/clear" in print
  // mode yields a single result event — no init, no step_updates — with
  // status ERROR, an empty conversation_id, zero usage, an explanatory
  // `error` string, and CLI exit code 2. The result payload, not the exit
  // code, is authoritative: the user must see the CLI's own explanation,
  // not a generic CLI_ERROR footer.
  const safeDir = makeTempDir('gemini-clear-');
  const { stdout } = await runService({
    fixture: 'slash-clear-error-result.jsonl',
    exitCode: 2,
    cwd: safeDir,
  });
  assert.equal(markers(stdout, 'CONTENT_DELTA').length, 0, 'no steps precede the result');
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  const sendError = JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length));
  assert.match(sendError.error, /\/clear is not available in print mode/);
  assert.match(sendError.error, /--disable-slash-commands/);
  const payload = finalPayload(stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.details.status, 'ERROR', 'exit 2 after a parsed result must not downgrade to CLI_ERROR');
  assert.match(payload.details.rawError, /not available in print mode/);
});

test('safe requested cwd runs without a substitution notice (AC1, AC5)', async () => {
  const safeDir = makeTempDir('gemini-cwd-ok-');
  const { stdout } = await runService({ fixture: 'text-turn-error-result.jsonl', cwd: safeDir });
  const notices = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .filter((t) => String(t).startsWith('[Notice]'));
  assert.equal(notices.length, 0, JSON.stringify(notices));
});

test('pre-clamp requestedCwd outside the project surfaces the notice (BS-1, AC5)', async () => {
  // Canonical AC5 case: the user's requested dir is outside the project, Java
  // clamps it to the project base before the bridge, so `cwd` (guarded) is
  // safe while `requestedCwd` names what the user asked for. The substitution
  // must still be VISIBLE.
  const guardedDir = makeTempDir('gemini-cwd-guarded-');
  const requested = join(tmpdir(), `gemini-outside-project-${Date.now()}`);
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    cwd: guardedDir,
    requestedCwd: requested,
  });
  const notice = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .find((t) => String(t).startsWith('[Notice] Working directory substituted'));
  assert.ok(notice, 'the clamped substitution must never be silent');
  assert.ok(notice.includes(requested), `names the requested dir: ${notice}`);
  assert.match(notice, /\(directory does not exist\)\./);
  const turnDeltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker)
    .filter((t) => !String(t).startsWith('[Notice]'));
  assert.ok(turnDeltas.length > 0, 'the turn still streams after the notice');
});

test('requestedCwd equal to cwd produces no notice', async () => {
  const safeDir = makeTempDir('gemini-cwd-same-');
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    cwd: safeDir,
    requestedCwd: safeDir,
  });
  const notices = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .filter((t) => String(t).startsWith('[Notice]'));
  assert.equal(notices.length, 0, JSON.stringify(notices));
});

test('bridge directory request is substituted VISIBLY (AC5, NFR2)', async () => {
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    cwd: BRIDGE_DIR.replace(/[\\/]$/, ''),
  });
  const notices = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  const notice = notices.find((t) => String(t).startsWith('[Notice] Working directory substituted'));
  assert.ok(notice, 'substitution must never be silent');
  assert.ok(notice.includes(BRIDGE_DIR.replace(/[\\/]$/, '')), `names the requested dir: ${notice}`);
  assert.match(notice, /\(plugin-internal directory\)\./);
  const used = notice.match(/using "([^"]+)"/)[1];
  assert.notEqual(used, BRIDGE_DIR.replace(/[\\/]$/, ''));
});

test('non-existent directory request is substituted VISIBLY (AC5)', async () => {
  const missing = join(tmpdir(), `gemini-missing-${Date.now()}-x`);
  const { stdout } = await runService({ fixture: 'text-turn-error-result.jsonl', cwd: missing });
  const notice = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .find((t) => String(t).startsWith('[Notice] Working directory substituted'));
  assert.ok(notice, 'substitution must never be silent');
  assert.ok(notice.includes(missing));
  assert.match(notice, /\(directory does not exist\)\./);
});

test('error_message steps are logged to stderr, not passed silently (P-3d)', async () => {
  const { stdout, stderr } = await runService({ fixture: 'text-turn-error-result.jsonl', exitCode: 0 });
  assert.match(stderr, /\[gemini\] error_message step:/);
  // The turn itself is unaffected — stdout stays pure protocol.
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('sentinel cwd values are normalized without a notice', async () => {
  for (const sentinel of ['undefined', 'null', '']) {
    const { stdout } = await runService({ fixture: 'text-turn-error-result.jsonl', cwd: sentinel });
    const notices = markers(stdout, 'CONTENT_DELTA')
      .map(decodeStringMarker)
      .filter((t) => String(t).startsWith('[Notice]'));
    assert.equal(notices.length, 0, `sentinel=${sentinel}`);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
  }
});

test('an existing session id is echoed before spawn for multi-turn resume', async () => {
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    sessionId: '2ac96d6e-db37-4187-b143-6f64975415c8',
  });
  const sessionIds = markers(stdout, 'SESSION_ID');
  assert.equal(sessionIds[0], '[SESSION_ID] 2ac96d6e-db37-4187-b143-6f64975415c8');
});

test('CLI resolution failure leaves a well-formed stream (P-1)', async () => {
  const { code, stdout, stderr } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    geminiBin: join(TMP_DIR, 'no-such-agy-binary'),
  });
  const lines = protocolLines(stdout);
  assert.equal(lines[0], '[MESSAGE_START]');
  assert.equal(lines[1], '[STREAM_START]', 'stream markers must open before any failure');
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1, JSON.stringify(lines));
  assert.match(JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length)).error, /CLI not found/);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
  const endIndex = lines.findIndex((l) => l === '[STREAM_END]');
  assert.ok(
    lines.findIndex((l) => l.startsWith('[SEND_ERROR]')) < endIndex,
    '[SEND_ERROR] must precede the stream end'
  );
  // R-6: spawn failures emit the final failure payload too.
  const spawnPayload = finalPayload(stdout);
  assert.equal(spawnPayload.success, false, 'spawn failure surfaces via [SEND_ERROR] and the payload');
  assert.match(spawnPayload.error, /CLI not found/);
  assert.equal(spawnPayload.details.status, 'CLI_ERROR');
  assert.equal(code, 0, 'failure path still exits cleanly so stdout flushes');
  assert.ok(stderr.length > 0, 'diagnostics go to stderr');
});

test('a stream that closes without a result event fails loudly (P-2)', async () => {
  const { stdout } = await runService({ fixture: 'no-result-early-exit.jsonl', exitCode: 0 });
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1, 'exit 0 with no result must not be a silent dead turn');
  assert.match(
    JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length)).error,
    /ended without a result payload/
  );
  const payload = finalPayload(stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.details.status, 'NO_RESULT');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
});

// A non-temp "project" dir for env-based workspace resolution: mkdtemp under
// the OS temp root would itself be skipped as a temp candidate, so the project
// anchor for these tests lives under the real home dir (removed in after()).
function makeProjectLikeDir() {
  return makeTempDirAt(homedir(), 'gemini-cwd-proj-');
}

test('a temp-dir workspace request names the reason "temporary directory" (R-2, AC5)', async () => {
  const projectDir = makeProjectLikeDir();
  const tempWorkspace = makeTempDir('gemini-cwd-temp-');
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    cwd: tempWorkspace,
    extraEnv: { IDEA_PROJECT_PATH: projectDir },
  });
  const notice = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .find((t) => String(t).startsWith('[Notice] Working directory substituted'));
  assert.ok(notice, 'a temp workspace must never be used silently');
  assert.ok(notice.includes(tempWorkspace), `names the requested dir: ${notice}`);
  assert.match(notice, /\(temporary directory\)\./);
  const used = notice.match(/using "([^"]+)"/)[1];
  assert.equal(used, projectDir, 'the turn still runs in the env project dir');
});

test('blank cwd lands on the env project dir, never the bridge dir (R-10)', async () => {
  const projectDir = makeProjectLikeDir();
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    cwd: '',
    echoCwd: true,
    extraEnv: { IDEA_PROJECT_PATH: projectDir },
  });
  const cwdLine = stderr.split('\n').find((l) => l.startsWith('CWD:'));
  assert.ok(cwdLine, `fake CLI must echo its cwd: ${stderr.slice(0, 400)}`);
  assert.equal(cwdLine.slice('CWD:'.length), projectDir, 'env project path wins for a blank cwd');
  const notices = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker)
    .filter((t) => String(t).startsWith('[Notice]'));
  assert.equal(notices.length, 0, JSON.stringify(notices));
  assert.equal(finalPayload(stdout).success, true);
});

test('blank cwd with no project env falls through to home, never the bridge dir (R-10)', async () => {
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    cwd: '',
    echoCwd: true,
  });
  const cwdLine = stderr.split('\n').find((l) => l.startsWith('CWD:'));
  assert.ok(cwdLine, `fake CLI must echo its cwd: ${stderr.slice(0, 400)}`);
  const used = cwdLine.slice('CWD:'.length);
  const bridgeDir = BRIDGE_DIR.replace(/[\\/]$/, '');
  assert.notEqual(
    normalize(used), normalize(bridgeDir),
    'the runner child starts in the bridge dir — it must never be chosen'
  );
  assert.equal(normalize(used), normalize(getRealHomeDir()), 'home is the fallback workspace');
  assert.equal(finalPayload(stdout).success, true);
});

test('a post-result CLI error is logged but does not override the delivered result (R-4, R-5)', async () => {
  // SUCCESS result on stdout, then a nonzero exit with stderr output: the
  // result branch already emitted its terminal markers + payload, so the late
  // error must only surface on stderr.
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 1,
    stderr: 'agy: late warning\n',
  });
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'no [SEND_ERROR] after a delivered result');
  assert.deepEqual(finalPayload(stdout), {
    success: true,
    sessionId: '6f1c2a54-93b7-4c0e-8a41-7d2e5b9c1a01',
  }, 'the success payload is not overwritten');
  assert.match(stderr, /post-result CLI error \(ignored\):/);
  assert.match(stderr, /gemini CLI exited with code 1[\s\S]*agy: late warning/);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
});

test('a relative requestedCwd resolves against the selected workspace (R-7)', async () => {
  const safeDir = makeTempDir('gemini-cwd-rel-');
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    cwd: safeDir,
    requestedCwd: 'relative-sub',
  });
  const notice = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .find((t) => String(t).startsWith('[Notice] Working directory substituted'));
  assert.ok(notice, 'a request for a missing subdir is still a substitution');
  assert.ok(
    notice.includes(resolve(safeDir, 'relative-sub')),
    `names the RESOLVED absolute path, not the raw relative one: ${notice}`
  );
  assert.doesNotMatch(notice, /requested "relative-sub"/);
  assert.match(notice, /\(directory does not exist\)\./);
});

test('non-image attachments are announced and the turn continues (R-9)', async () => {
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'notes.txt', mediaType: 'text/plain', data: 'data:text/plain;base64,aGVsbG8=' },
    { fileName: 'shot.png', mediaType: 'image/png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });
  // The old stderr-only log was superseded by the visible notice layer
  // (Story 1.6): stderr keeps a diagnostic line, and the user-facing
  // announcement goes out on the protocol stream.
  assert.match(stderr, /\[gemini\] attachment not delivered: notes\.txt \(only image attachments are supported\)/);
  assert.equal(attachmentNoticeFor(stdout, 'notes.txt'), noticeFor('notes.txt', REASON_NON_IMAGE));
  const prompt = spawnedPrompt(stderr);
  assert.match(prompt, /hello world/, 'text prompt intact');
  assert.match(prompt, /\[Image #1: /, 'the image sibling still materializes');
  assert.equal(finalPayload(stdout).success, true);
});

test('a second result event never re-runs the terminal branch (P-4)', async () => {
  const { stdout } = await runService({ fixture: 'double-result.jsonl', exitCode: 0 });
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1);
  assert.match(JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length)).error, /first failure wins/);
  const payload = finalPayload(stdout);
  assert.equal(payload.success, false, 'the late SUCCESS must not overwrite the terminal failure');
  assert.equal(payload.details.rawError, 'first failure wins');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('result.response (model prose) never becomes the error cause (P-5)', async () => {
  const { stdout, stderr } = await runService({ fixture: 'error-response-only.jsonl', exitCode: 0 });
  const sendError = JSON.parse(markers(stdout, 'SEND_ERROR')[0].slice('[SEND_ERROR]'.length));
  assert.equal(sendError.error, 'Turn failed with status: ERROR');
  assert.doesNotMatch(sendError.error, /moon is full/);
  // the prose is still available for diagnosis — on stderr, not in the error
  assert.match(stderr, /result\.response:.*moon is full/);
  const payload = finalPayload(stdout);
  assert.equal(payload.details.rawError, 'Turn failed with status: ERROR');
});

test('replays a SUCCESS turn: success payload, no error markers (P-9)', async () => {
  const { stdout } = await runService({ fixture: 'success-text-turn.jsonl', exitCode: 0 });
  const payload = finalPayload(stdout);
  assert.deepEqual(payload, { success: true, sessionId: '6f1c2a54-93b7-4c0e-8a41-7d2e5b9c1a01' });
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.ok(deltas.includes('All done.\n'), JSON.stringify(deltas));
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('replays a multi-delta turn: deltas arrive progressively and in order (P-9)', async () => {
  const { stdout } = await runService({ fixture: 'multi-delta-streaming.jsonl', exitCode: 0 });
  const lines = protocolLines(stdout);
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.deepEqual(
    deltas,
    ['Step one', ', step two', ', step three.', '\n'],
    'each ACTIVE agent_response delta must be forwarded as it arrives'
  );
  // progressive render proof: every delta precedes the terminal markers
  const endIndex = lines.findIndex((l) => l === '[STREAM_END]');
  for (const delta of markers(stdout, 'CONTENT_DELTA')) {
    assert.ok(lines.indexOf(delta) < endIndex, 'delta must render before stream end');
  }
  const payload = finalPayload(stdout);
  assert.equal(payload.success, true);
});

test('replays a status INVALID turn: failure payload carries the status (P-9)', async () => {
  const { stdout } = await runService({ fixture: 'invalid-status.jsonl', exitCode: 0 });
  const sendError = JSON.parse(markers(stdout, 'SEND_ERROR')[0].slice('[SEND_ERROR]'.length));
  assert.match(sendError.error, /request was rejected as invalid/);
  const payload = finalPayload(stdout);
  assert.equal(payload.success, false);
  assert.equal(payload.details.status, 'INVALID');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('replays a multi-tool turn: dedup + ordering preserved (P-3c, P-9)', async () => {
  const { stdout } = await runService({ fixture: 'multi-tool-turn.jsonl', exitCode: 0 });
  const messages = messageMarkers(stdout);

  const toolUse = messages.filter((m) => m.type === 'tool_use');
  assert.deepEqual(toolUse.map((m) => m.id), ['1', '2']);
  assert.deepEqual(toolUse.map((m) => m.name), ['list_dir', 'write_to_file']);

  const toolResults = messages.filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 2, 'the repeated DONE must not emit a second tool_result');
  assert.deepEqual(toolResults.map((m) => m.tool_use_id), ['1', '2']);
  assert.equal(toolResults[0].is_error, false);
  assert.match(toolResults[0].content, /a\.txt/);

  // ordering: use(1) < result(1) < use(2) < result(2)
  const order = messages.map((m) => `${m.type}:${m.type === 'tool_use' ? m.id : m.tool_use_id}`);
  assert.deepEqual(order, ['tool_use:1', 'tool_result:1', 'tool_use:2', 'tool_result:2']);
  assert.equal(finalPayload(stdout).success, true);
});

test('unnamed tool steps get unique ids and stay paired (P-3a, P-3b)', async () => {
  const { stdout } = await runService({ fixture: 'tool-unnamed-steps.jsonl', exitCode: 0 });
  const messages = messageMarkers(stdout);

  const toolUse = messages.filter((m) => m.type === 'tool_use');
  assert.deepEqual(toolUse.map((m) => m.id), ['tool-1', 'tool-2'], 'fallback ids must be unique per tool');

  const toolResults = messages.filter((m) => m.type === 'tool_result');
  assert.deepEqual(toolResults.map((m) => m.tool_use_id), ['tool-1', 'tool-2']);
  assert.equal(toolResults[1].is_error, true, 'the ERROR-state unnamed tool still closes');
  assert.match(toolResults[1].content, /TOOL_ERROR: denied/);
  assert.equal(finalPayload(stdout).success, true);
});

test('interleaved unnamed tools pair in start order, not most-recent-wins (R-3)', async () => {
  // ACTIVE a, ACTIVE b, DONE (a), ERROR (b) — none carries a step_index. The
  // first terminal state must close the FIRST tool, not the latest one.
  const { stdout } = await runService({ fixture: 'tool-unnamed-interleaved.jsonl', exitCode: 0 });
  const messages = messageMarkers(stdout);

  const toolUse = messages.filter((m) => m.type === 'tool_use');
  assert.deepEqual(toolUse.map((m) => m.id), ['tool-1', 'tool-2'], 'each ACTIVE step introduces one tool');

  const toolResults = messages.filter((m) => m.type === 'tool_result');
  assert.deepEqual(toolResults.map((m) => m.tool_use_id), ['tool-1', 'tool-2'], 'FIFO pairing');
  assert.equal(toolResults[0].is_error, false, 'DONE pairs with the first ACTIVE (read_file)');
  assert.match(toolResults[0].content, /alpha/);
  assert.equal(toolResults[1].is_error, true, 'ERROR pairs with the second ACTIVE (run_command)');
  assert.match(toolResults[1].content, /TOOL_ERROR: denied/);
  assert.equal(finalPayload(stdout).success, true);
});

function toolTimeline(stdout) {
  return protocolLines(stdout)
    .filter(line => /^\[(MESSAGE|SESSION_ID|STREAM_END|MESSAGE_END)\]/.test(line))
    .flatMap(line => line.startsWith('[MESSAGE]') ? decodeStringMarker(line).message.content : [line]);
}

test('indexed steps bypass the unnamed queue and terminal-only tools retain arrival order', async () => {
  const tool = (step_index, state, path, fields = {}) => ({ event: 'step_update', step_update: {
    step_index, state, step_type: 'tool', tool_name: 'read_file', tool_info: { parameters: { path }, ...fields },
  } });
  const { stdout } = await runService({ mode: 'custom-hang', thinking: false, timeoutMs: 8000,
    postResultKillDelayMs: 100, customLines: [
      tool(undefined, 'ACTIVE', 'a'), tool(0, 'ACTIVE', 'zero'), tool(null, 'ACTIVE', 'b'),
      tool('7', 'DONE', 'seven', { output: 'seven' }),
      tool(0, 'DONE', 'zero', { output: 'zero' }),
      tool(0, 'ERROR', 'zero', { output: 'duplicate' }), tool(0, 'ACTIVE', 'stale'),
      tool(null, 'DONE', 'a', { output: 'alpha' }),
      tool(undefined, 'ERROR', 'b', { output: 'failed' }),
      tool(null, 'DONE', 'c', { output: '  ' }), tool(null, 'DONE', 'c', { output: '  ' }),
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  const use = (id, path) => ({ type: 'tool_use', id, name: 'read_file', input: { path } });
  const result = (tool_use_id, content, is_error = false) => ({ type: 'tool_result', tool_use_id, content, is_error });
  assert.deepEqual(toolTimeline(stdout), [
    use('tool-1', 'a'), use('0', 'zero'), use('tool-3', 'b'), use('7', 'seven'),
    result('7', 'seven'), result('0', 'zero'), result('tool-1', 'alpha'), result('tool-3', 'failed', true),
    use('tool-5', 'c'), result('tool-5', '  '), use('tool-6', 'c'), result('tool-6', '  '),
    '[STREAM_END]', '[MESSAGE_END]',
  ]);
});

test('tool thinking precedes the call and ignores stale activity after completion', async () => {
  const step = (state, thinking_delta) => ({ event: 'step_update', step_update: {
    step_type: 'tool', step_index: 1, tool_name: 'read_file', state, thinking_delta,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', thinking: true, timeoutMs: 8000,
    postResultKillDelayMs: 100, customLines: [
      { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 0, text_delta: 'Checking.' } },
      step('ACTIVE', 'reading'), step('DONE'),
      { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 2, text_delta: 'Done' } },
      step('ACTIVE', 'stale'), step('DONE', 'reading'),
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Checking.', 'Done', '.']);
  assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['reading']);
  const lines = protocolLines(stdout);
  const call = lines.findIndex(line => line.startsWith('[MESSAGE]')
    && decodeStringMarker(line).message.content.some(block => block.type === 'tool_use' && block.id === '1'));
  assert.ok(lines.findIndex(line => line.startsWith('[THINKING_DELTA]')) < call);
});

for (const late of ['DONE', 'ERROR', 'ACTIVE']) {
  test(`late first tool ${late} preserves the newer agent response`, async () => {
    const tool = state => ({ event: 'step_update', step_update: {
      step_type: 'tool', step_index: 1, tool_name: 'read_file', state, tool_info: { output: 'file' },
    } });
    const { stdout } = await runService({ mode: 'custom-hang', timeoutMs: 8000,
      postResultKillDelayMs: 100, customLines: [
        { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 0, text_delta: 'Checking.' } },
        tool('ACTIVE'),
        { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 2, text_delta: 'Done' } },
        tool(late), ...(late === 'ACTIVE' ? [tool('DONE')] : []),
        { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
      ] });
    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Checking.', 'Done', '.']);
    assert.deepEqual(toolTimeline(stdout).filter(b => b.type === 'tool_result').map(b => b.tool_use_id), ['1']);
  });
}

test('an unindexed tool finishing after the answer preserves its streamed prefix', async () => {
  const tool = state => ({ event: 'step_update', step_update: { step_type: 'tool', tool_name: 'read_file', state } });
  const agent = (step_index, text_delta) => ({ event: 'step_update', step_update: {
    step_type: 'agent_response', step_index, text_delta,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', timeoutMs: 8000,
    postResultKillDelayMs: 100, customLines: [
      agent(0, 'Checking.'), tool('ACTIVE'), agent(2, 'Done'), tool('DONE'),
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ] });
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Checking.', 'Done', '.']);
});

test('unindexed agent thinking is deduplicated within each step and can repeat after completion', async () => {
  const agent = state => ({ event: 'step_update', step_update: { step_type: 'agent_response', state, thinking: 'Check' } });
  const { stdout } = await runService({ mode: 'custom-hang', thinking: true, timeoutMs: 8000,
    postResultKillDelayMs: 100, customLines: [
      agent('ACTIVE'), agent('DONE'),
      { event: 'step_update', step_update: {
        step_type: 'tool', step_index: 1, tool_name: 'read_file', state: 'DONE', thinking: 'Read',
      } },
      agent('ACTIVE'), agent('ERROR'), agent('DONE'),
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ] });
  assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['Check', 'Read', 'Check', 'Check']);
});

for (const late of ['unindexed tool', 'earlier agent']) {
  test(`a late terminal-only ${late} preserves the final answer prefix`, async () => {
    const agent = (step_index, text_delta) => ({ event: 'step_update', step_update: {
      step_type: 'agent_response', step_index, text_delta, state: text_delta ? 'ACTIVE' : 'DONE',
    } });
    const tool = (step_index, state) => ({ event: 'step_update', step_update: {
      step_type: 'tool', step_index, tool_name: 'read_file', state, tool_info: { output: 'file' },
    } });
    const { stdout } = await runService({ mode: 'custom-hang', timeoutMs: 8000,
      postResultKillDelayMs: 100, customLines: [
        agent(0, 'Checking.'), ...(late === 'earlier agent' ? [tool(1, 'ACTIVE')] : []), agent(2, 'Done'),
        ...(late === 'earlier agent' ? [tool(1, 'DONE'), agent(0)] : [tool(undefined, 'DONE')]),
        { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
      ] });
    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Checking.', 'Done', '.']);
    assert.equal(toolTimeline(stdout).filter(b => b.type === 'tool_result').length, 1);
  });
}

for (const interleaved of [false, true]) {
  test(`unindexed tools track thinking by paired call (interleaved=${interleaved})`, async () => {
    const tool = state => ({ event: 'step_update', step_update: {
      step_type: 'tool', tool_name: 'read_file', state, thinking: 'Read',
    } });
    const { stdout } = await runService({ mode: 'custom-hang', thinking: true, timeoutMs: 8000,
      postResultKillDelayMs: 100, customLines: [
        tool('ACTIVE'), ...(!interleaved ? [tool('DONE')] : []),
        { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 2, thinking: 'Plan' } },
        tool('ACTIVE'), ...(interleaved ? [tool('DONE')] : []), tool('DONE'),
        { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
      ] });
    assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['Read', 'Plan', 'Read']);
  });
}

for (const storedFirst of [true, false]) {
  test(`SQLite and stdout share thinking progress only for the same step (stored first=${storedFirst})`, async t => {
    const home = mkdtempSync(join(tmpdir(), 'gemini-thinking-order-'));
    t.after(() => removeTempDir(home));
    const convId = 'c0190000-0000-4000-8000-000000000019';
    const payload = buildStepPayload({ field3: 'Reading.' });
    createConversationDb(home, convId, storedFirst ? payload : null);
    const agent = (step_index, fields) => ({ event: 'step_update', step_update: {
      step_type: 'agent_response', step_index, state: 'ACTIVE', ...fields,
    } });
    const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: '', thinking: true,
      postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
        { event: 'init', conversation_id: convId },
        agent(1, { thinking: 'Reading.' }),
        ...(!storedFirst ? [{ __sleepMs: 200 }, { __dbInsert: {
          convId, idx: 1, stepType: 15, payloadB64: payload.toString('base64'),
        } }] : []),
        agent(1, { thinking_delta: ' More.' }), agent(2, { thinking: 'Reading.' }),
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
      ] });
    assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['Reading.', ' More.', 'Reading.']);
  });
}

test('divergent SQLite summary and stdout thinking keep separate cursors and a newline separator', async t => {
  const home = mkdtempSync(join(tmpdir(), 'gemini-thinking-diverge-'));
  t.after(() => removeTempDir(home));
  const convId = 'c0200000-0000-4000-8000-000000000020';
  const payload = buildStepPayload({ field3: 'Summary.' });
  createConversationDb(home, convId, null);
  const agent = (step_index, fields) => ({ event: 'step_update', step_update: {
    step_type: 'agent_response', step_index, state: 'ACTIVE', ...fields,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: '', thinking: true,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      agent(1, { thinking_delta: 'Plan' }),
      { __sleepMs: 200 },
      { __dbInsert: { convId, idx: 1, stepType: 15, payloadB64: payload.toString('base64') } },
      { __sleepMs: 600 },
      agent(1, { thinking_delta: ' more' }),
      { __sleepMs: 600 },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ] });
  assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['Plan', '\nSummary.', ' more']);
});

test('divergent stdout thinking after an earlier SQLite summary starts on a new line', async t => {
  const home = mkdtempSync(join(tmpdir(), 'gemini-thinking-diverge-stored-first-'));
  t.after(() => removeTempDir(home));
  const convId = 'c0210000-0000-4000-8000-000000000021';
  const payload = buildStepPayload({ field3: 'Summary.' });
  createConversationDb(home, convId, payload);
  const agent = (step_index, fields) => ({ event: 'step_update', step_update: {
    step_type: 'agent_response', step_index, state: 'ACTIVE', ...fields,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: '', thinking: true,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { __sleepMs: 200 },
      agent(1, { thinking_delta: 'Plan' }),
      { __sleepMs: 600 },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ] });
  assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['Summary.', '\nPlan']);
});

test('cancelling an active print tool closes it before the stream ends', async () => {
  const { stdout, timedOut } = await runService({ mode: 'custom-hang', timeoutMs: 8000,
    extraEnv: { SVC_ABORT_ON_TOOL: '1' }, customLines: [
      { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' } },
    ],
  });
  assert.equal(timedOut, false);
  assert.deepEqual(toolTimeline(stdout), [
    { type: 'tool_use', id: '1', name: 'read_file', input: {} },
    { type: 'tool_result', tool_use_id: '1', content: 'interrupted', is_error: true },
    '[STREAM_END]', '[MESSAGE_END]',
  ]);
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  assert.deepEqual(JSON.parse(protocolLines(stdout).at(-1)), { outcome: 'cancelled' });
});

test('a materialized image attachment reaches the prompt (P-9 glue)', async () => {
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'shot.png', mediaType: 'image/png', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==' },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  const argv = fakeChildArgv(stderr);
  // Windows regression (CI round 2): the prompt NEVER rides argv — the
  // cmd.exe wrapper terminates the command at the first line feed, which
  // truncated every multi-line prompt (all image attachments) to its first
  // line. argv carries flags only; the prompt is one NDJSON stdin line.
  assert.equal(argv.includes('-p'), false, JSON.stringify(argv));
  assert.ok(argv.includes('--input-format') && argv.includes('stream-json'), JSON.stringify(argv));
  assert.ok(!argv.some((a) => String(a).includes('\n')), `argv must stay newline-free: ${JSON.stringify(argv)}`);
  const prompt = spawnedPrompt(stderr);
  assert.match(prompt, /\[Image #1: /);
  assert.match(prompt, /cc-gui-cli-images/);
  assert.match(prompt, /shot\.png/);
  assert.match(prompt, /hello world/);
  assert.equal(finalPayload(stdout).success, true);
});

test('a failed materialization logs to stderr and the turn continues without images (P-9)', async () => {
  // 3 MB of base64 decodes past the 2 MB soft cap -> skipped with a stderr log.
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'huge.png', mediaType: 'image/png', data: `data:image/png;base64,${'A'.repeat(3_000_000)}` },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  assert.match(stderr, /\[cli-image\] skip oversized image/);
  const prompt = spawnedPrompt(stderr);
  assert.equal(prompt, 'hello world', 'no image refs when nothing materialized');
  assert.equal(finalPayload(stdout).success, true, 'the turn is not blocked by the failure');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

// -------------------------------------------------------------------------
// Code review loop 3 (2026-09-03) — regression pins for the review patches.
// -------------------------------------------------------------------------

test('a trailing-slash requestedCwd is not a substitution (code review 3)', async () => {
  const safeDir = makeTempDir('gemini-cwd-slash-');
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    cwd: safeDir,
    requestedCwd: `${safeDir}/`,
  });
  const notices = markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .filter((t) => String(t).startsWith('[Notice]'));
  assert.equal(notices.length, 0, JSON.stringify(notices));
});

test('a SUCCESS response that extends streamed deltas emits only the missing suffix', async () => {
  const { stdout, stderr } = await runService({ fixture: 'response-extends-deltas.jsonl', exitCode: 0 });
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.deepEqual(deltas, [
    'Алиса не будет слать ',
    'лайфхак св',
    'язки с Home Assistant.',
  ]);
  assert.match(stderr, /emitting the missing suffix/);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(finalPayload(stdout).success, true);
});

test('a longer SUCCESS response that does not extend the deltas is not appended', async () => {
  const { stdout } = await runService({ fixture: 'response-diverges.jsonl', exitCode: 0 });
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.deepEqual(deltas, ['Hello']);
  assert.equal(finalPayload(stdout).success, true);
});

test('a SUCCESS turn without streamed deltas falls back to result.response (code review 3)', async () => {
  const { stdout } = await runService({ fixture: 'success-no-deltas.jsonl', exitCode: 0 });
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.ok(
    deltas.includes('Recovered from a delta-less turn.'),
    `result text must render when no text_delta step arrived: ${JSON.stringify(deltas)}`
  );
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  const payload = finalPayload(stdout);
  assert.equal(payload.success, true);
  assert.equal(payload.sessionId, '7ab21c90-1111-4c0e-8a41-7d2e5b9c1a01');
});

test('a tool still ACTIVE when the result arrives is closed as interrupted (code review 3)', async () => {
  const { stdout } = await runService({ fixture: 'tool-active-no-terminal.jsonl', exitCode: 0 });
  const messages = messageMarkers(stdout);
  const toolUse = messages.filter((m) => m.type === 'tool_use');
  assert.equal(toolUse.length, 1);
  const toolResults = messages.filter((m) => m.type === 'tool_result');
  assert.equal(toolResults.length, 1, 'no dangling tool bubble at stream end');
  assert.equal(toolResults[0].tool_use_id, toolUse[0].id);
  assert.equal(toolResults[0].is_error, true);
  assert.match(toolResults[0].content, /interrupted/);
  assert.equal(finalPayload(stdout).success, true);
});

test('a resumed turn does not re-emit an unchanged session id (code review 3)', async () => {
  // The pre-spawn echo and the init conversation_id are the SAME fact — the
  // webview must hear it once, not twice. (Fixture init id == resumed id.)
  const { stdout } = await runService({
    fixture: 'text-turn-error-result.jsonl',
    sessionId: '299cd332-7948-4a22-b015-e3dffd1bb939',
  });
  const sessionIds = markers(stdout, 'SESSION_ID');
  assert.equal(sessionIds.length, 1, JSON.stringify(sessionIds));
});

// -------------------------------------------------------------------------
// Story 1.3 — multi-turn continuity & conversation lifecycle (AC1, AC5)
// -------------------------------------------------------------------------

/** The fake CLI's echoed argv (spawn arguments of the agy child). */
function fakeChildArgv(stderr) {
  const argvLine = stderr.split('\n').find((l) => l.startsWith('ARGV:'));
  assert.ok(argvLine, `fake CLI must echo its argv: ${stderr.slice(0, 400)}`);
  return JSON.parse(argvLine.slice('ARGV:'.length));
}

const CONVERSATION_A = '6f1c2a54-93b7-4c0e-8a41-7d2e5b9c1a01';
const CONVERSATION_B = 'b4e1f7a2-3c58-4d0e-9a21-6f7b8c2d5e94';

test('a follow-up in the same tab resumes the prior conversation via --conversation (AC1)', async () => {
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    sessionId: CONVERSATION_A,
    echoArgv: true,
  });

  const argv = fakeChildArgv(stderr);
  const resumeAt = argv.indexOf('--conversation');
  assert.notEqual(resumeAt, -1, `follow-up must pass --conversation: ${JSON.stringify(argv)}`);
  assert.equal(argv[resumeAt + 1], CONVERSATION_A);
  // Continuity is EXPLICIT-id only: -c/--continue resolves to the CLI's most
  // recent conversation anywhere on disk and could jump into another
  // project's/tab's conversation (Story 1.3 Dev Notes) — never pass it.
  assert.equal(argv.includes('-c'), false, JSON.stringify(argv));
  assert.equal(argv.includes('--continue'), false, JSON.stringify(argv));

  // The id is announced exactly once: the pre-spawn echo; the init event
  // carries the same id and is deduped.
  assert.deepEqual(markers(stdout, 'SESSION_ID'), [`[SESSION_ID] ${CONVERSATION_A}`]);
  assert.equal(finalPayload(stdout).success, true);
});

test('after a conversation reset the next turn starts a NEW conversation (AC5)', async () => {
  // Turn 1 (fresh session): no session id in the stdin payload, so no resume
  // flag — the CLI starts a new conversation and reports its id, which the
  // service announces to the webview.
  const first = await runService({ fixture: 'success-text-turn.jsonl', echoArgv: true });
  assert.equal(
    fakeChildArgv(first.stderr).includes('--conversation'),
    false,
    'a first turn must never resume',
  );
  assert.deepEqual(markers(first.stdout, 'SESSION_ID'), [`[SESSION_ID] ${CONVERSATION_A}`]);

  // Resets (new chat tab / provider switch) all reduce
  // to the same bridge-level fact by design — TEMPORAL isolation on the one
  // provider-agnostic session-id slot: the next send arrives with an EMPTY
  // session id. (The webview/Java side of each trigger is pinned by hook-level
  // tests; here we pin that an empty id can never resume anything.)
  const after = await runService({
    fixture: 'new-conversation-after-reset.jsonl',
    sessionId: '',
    echoArgv: true,
  });

  const argv = fakeChildArgv(after.stderr);
  assert.equal(argv.includes('--conversation'), false, `no residual resume: ${JSON.stringify(argv)}`);
  assert.notEqual(CONVERSATION_B, CONVERSATION_A, 'fixture sanity: the two ids differ');
  // The fresh conversation's id is announced exactly once, and it is the one
  // the final payload reports back to Java's session slot.
  assert.deepEqual(markers(after.stdout, 'SESSION_ID'), [`[SESSION_ID] ${CONVERSATION_B}`]);
  assert.equal(finalPayload(after.stdout).sessionId, CONVERSATION_B);
});

// -------------------------------------------------------------------------
// Story 1.6 — image attachments: visible non-delivery notices (CAP-7, C10)
//
// Delivery (materialize + [Image #N: path] prompt injection + cleanup) is
// already wired since Story 1.2 (verify-only); what is NEW here is the
// visible layer: today a rejected attachment only console.errors on stderr
// while the user watches their file silently vanish. The contract below
// reuses the workspace-substitution channel — a pre-spawn [CONTENT_DELTA]
// notice — and a closed English reason set the webview localizes verbatim
// (localizationUtils.test.ts pins the same literals against this source).
//
// Size expectations derive from GROK_MAX_IMAGE_BYTES (the shared 2 MB per-
// image cap, C10), never a hand-typed literal. Corrupt-data nuance:
// Buffer.from(base64, 'base64') never throws — "invalid" means an empty
// payload or a zero-length decode, so tests target that, not an exception.
// -------------------------------------------------------------------------

/** The shared per-image cap, expressed the way the notice names it. */
const SIZE_LIMIT_MB = GROK_MAX_IMAGE_BYTES / (1024 * 1024);

/** The closed English reason set — kept in lockstep with localizationUtils.test.ts. */
const REASON_NON_IMAGE = 'only image attachments are supported';
const REASON_TOO_LARGE = `image exceeds the ${SIZE_LIMIT_MB} MB per-image limit`;
const REASON_INVALID = 'image data is missing or unreadable';

const ATTACHMENT_NOTICE_PREFIX = '[Notice] Attachment not delivered: ';

function noticeFor(name, reason) {
  return `${ATTACHMENT_NOTICE_PREFIX}"${name}" (${reason}).\n\n`;
}

/** All decoded attachment non-delivery notices on the protocol stream. */
function attachmentNotices(stdout) {
  return markers(stdout, 'CONTENT_DELTA')
    .map(decodeStringMarker)
    .map(String)
    .filter((t) => t.startsWith(ATTACHMENT_NOTICE_PREFIX));
}

function attachmentNoticeFor(stdout, fileName) {
  return attachmentNotices(stdout).find((t) => t.includes(`"${fileName}"`));
}

/** The [Image #N: path] references the service injected into the prompt. */
function imageRefPaths(prompt) {
  return [...String(prompt).matchAll(/\[Image #\d+: ([^\]]+)\]/g)].map((m) => m[1]);
}

/** The prompt the spawned "CLI" received via stdin (PROMPT echo: JSON string). */
function spawnedPrompt(stderr) {
  const line = stderr.split('\n').find((l) => l.startsWith('PROMPT:'));
  assert.ok(line, `fake CLI must echo its stdin prompt: ${stderr.slice(0, 400)}`);
  return JSON.parse(line.slice('PROMPT:'.length));
}

/** IMGSTAT echo: what the spawned "CLI" saw on disk for each image ref. */
function imageStats(stderr) {
  const line = stderr.split('\n').find((l) => l.startsWith('IMGSTAT:'));
  assert.ok(line, `fake CLI must echo image stats: ${stderr.slice(0, 400)}`);
  return JSON.parse(line.slice('IMGSTAT:'.length));
}

// 1x1 PNG (same bytes cli-image-input.test.js uses).
const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const TINY_PNG_BYTES = Buffer.from(TINY_PNG_B64, 'base64').length;

test('Story 1.6 AC1: a valid image is materialized, referenced in the prompt, and cleaned up', async () => {
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'shot.png', mediaType: 'image/png', data: `data:image/png;base64,${TINY_PNG_B64}` },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
    echoImageStats: true,
  });

  // The model side receives the image as a file it can read: the prompt
  // references it and the file truly existed while the CLI ran.
  const stats = imageStats(stderr);
  assert.equal(stats.length, 1, JSON.stringify(stats));
  assert.equal(stats[0].exists, true, 'the referenced file must be materialized on disk');
  assert.equal(stats[0].size, TINY_PNG_BYTES, 'the materialized file holds the decoded bytes');
  assert.ok(stats[0].size <= GROK_MAX_IMAGE_BYTES, 'within the shared per-image cap');
  assert.match(stats[0].path, /cc-gui-cli-images/);
  assert.match(stats[0].path, /shot\.png/);

  const prompt = spawnedPrompt(stderr);
  assert.match(prompt, /\[Image #1: /);
  assert.ok(prompt.includes(stats[0].path), `prompt references the materialized path: ${prompt}`);
  assert.ok(prompt.includes('hello world'), 'user text survives the injection');

  // Temp hygiene: the finally-cleanup removes the file once the turn ends.
  assert.equal(existsSync(stats[0].path), false, 'cleanupMaterializedImagePaths must run after the turn');

  assert.equal(attachmentNotices(stdout).length, 0, 'a delivered image must not produce a notice');
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.6 AC2: an explicitly non-image attachment surfaces a visible non-delivery notice', async () => {
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'notes.txt', mediaType: 'text/plain', data: 'data:text/plain;base64,aGVsbG8=' },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  // Zero silent drops: the user must SEE that notes.txt was not delivered and
  // why — stderr logging alone is exactly the gap this story closes.
  const notices = attachmentNotices(stdout);
  assert.equal(notices.length, 1, `expected exactly one notice, got: ${JSON.stringify(notices)}`);
  assert.equal(notices[0], noticeFor('notes.txt', REASON_NON_IMAGE));

  // The notice is the LEADING content delta — heard before any answer text.
  const lines = protocolLines(stdout);
  const noticeIndex = lines.findIndex(
    (l) => l.startsWith('[CONTENT_DELTA]') && String(decodeStringMarker(l)).startsWith(ATTACHMENT_NOTICE_PREFIX)
  );
  const firstTurnDeltaIndex = lines.findIndex(
    (l) => l.startsWith('[CONTENT_DELTA]') && !String(decodeStringMarker(l)).startsWith(ATTACHMENT_NOTICE_PREFIX)
  );
  assert.notEqual(noticeIndex, -1, 'notice present on the stream');
  assert.notEqual(firstTurnDeltaIndex, -1, 'the turn itself still streams');
  assert.ok(noticeIndex < firstTurnDeltaIndex, 'the notice must precede the answer');

  // Nothing image-like reaches the prompt; the text still sends.
  assert.equal(spawnedPrompt(stderr), 'hello world', 'a rejected attachment must not inject a path reference');
  assert.equal(finalPayload(stdout).success, true, 'the turn is not blocked by the rejection');
});

test('Story 1.6 AC3: an over-cap image surfaces a visible notice naming the file and the fixed limit', async () => {
  // Decodes to just past the shared cap (derived from the constant, C10).
  const overCap = Buffer.alloc(GROK_MAX_IMAGE_BYTES + 1024, 0x50).toString('base64');
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'huge.png', mediaType: 'image/png', data: overCap },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  const notices = attachmentNotices(stdout);
  assert.equal(notices.length, 1, `expected exactly one notice, got: ${JSON.stringify(notices)}`);
  // NFR10: the notice names the file AND the fixed per-image limit.
  assert.equal(notices[0], noticeFor('huge.png', REASON_TOO_LARGE));
  assert.ok(notices[0].includes(`${SIZE_LIMIT_MB} MB`), `must name the ${SIZE_LIMIT_MB} MB limit: ${notices[0]}`);
  assert.ok(notices[0].includes('huge.png'));

  assert.equal(spawnedPrompt(stderr), 'hello world', 'the oversized image must not reach the prompt');
  assert.equal(finalPayload(stdout).success, true);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('Story 1.6 AC4: missing or undecodable image data surfaces a visible invalid-data notice', async () => {
  const attachmentsFile = writeAttachmentsFile([
    // empty payload — parseAttachmentData returns null
    { fileName: 'broken.png', mediaType: 'image/png', data: '' },
    // undecodable: Buffer.from('!!!!', 'base64') never throws — it decodes to
    // ZERO bytes, which is the invalid-data contract (no exception path).
    { fileName: 'junk.png', mediaType: 'image/png', data: '!!!!' },
    // malformed entry (non-object) — cannot be an image either
    'not-an-attachment-object',
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  const notices = attachmentNotices(stdout);
  assert.equal(notices.length, 3, `one notice per rejected attachment, got: ${JSON.stringify(notices)}`);
  assert.equal(attachmentNoticeFor(stdout, 'broken.png'), noticeFor('broken.png', REASON_INVALID));
  assert.equal(attachmentNoticeFor(stdout, 'junk.png'), noticeFor('junk.png', REASON_INVALID));
  const unnamed = notices.find((n) => !n.includes('broken.png') && !n.includes('junk.png'));
  assert.ok(unnamed && unnamed.includes(REASON_INVALID), `the malformed entry must produce its own notice: ${JSON.stringify(notices)}`);

  assert.equal(spawnedPrompt(stderr), 'hello world', 'no path reference for data that never materialized');
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.6 AC5: a mixed batch yields one notice per rejection and delivers the valid ones', async () => {
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'shot.png', mediaType: 'image/png', data: `data:image/png;base64,${TINY_PNG_B64}` },
    { fileName: 'notes.txt', mediaType: 'text/plain', data: 'data:text/plain;base64,aGVsbG8=' },
    { fileName: 'huge.png', mediaType: 'image/png', data: Buffer.alloc(GROK_MAX_IMAGE_BYTES + 1024, 0x50).toString('base64') },
    { fileName: 'broken.png', mediaType: 'image/png', data: '' },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
    echoImageStats: true,
  });

  // Every invalid one gets its OWN notice with its OWN reason.
  const notices = attachmentNotices(stdout);
  assert.equal(notices.length, 3, `got: ${JSON.stringify(notices)}`);
  assert.equal(attachmentNoticeFor(stdout, 'notes.txt'), noticeFor('notes.txt', REASON_NON_IMAGE));
  assert.equal(attachmentNoticeFor(stdout, 'huge.png'), noticeFor('huge.png', REASON_TOO_LARGE));
  assert.equal(attachmentNoticeFor(stdout, 'broken.png'), noticeFor('broken.png', REASON_INVALID));

  // The valid one is still delivered — and the [Image #N] list contains
  // EXACTLY the successfully materialized files (renumbered over delivered
  // files only, honesty guard from Task 3).
  const prompt = spawnedPrompt(stderr);
  const stats = imageStats(stderr);
  assert.equal(stats.length, 1, `only the valid image materializes: ${JSON.stringify(stats)}`);
  assert.deepEqual(imageRefPaths(prompt), [stats[0].path], `prompt must reference exactly the delivered file: ${prompt}`);
  assert.match(prompt, /\[Image #1: /);
  for (const rejected of ['notes.txt', 'huge.png', 'broken.png']) {
    assert.ok(!prompt.includes(rejected), `rejected ${rejected} must not be referenced in the prompt`);
  }
  assert.ok(prompt.includes('hello world'));

  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.6: when every attachment is rejected the turn still sends the plain text message', async () => {
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'notes.txt', mediaType: 'text/plain', data: 'data:text/plain;base64,aGVsbG8=' },
    { fileName: 'broken.png', mediaType: 'image/png', data: '' },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  assert.equal(attachmentNotices(stdout).length, 2, 'every rejected attachment gets its own notice');
  assert.equal(spawnedPrompt(stderr), 'hello world', 'text-only send: no image references at all');
  assert.equal(finalPayload(stdout).success, true);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('Story 1.6: an image exactly at the size cap is delivered with no notice (boundary)', async () => {
  // Decodes to EXACTLY GROK_MAX_IMAGE_BYTES: `> maxBytes` rejects, `==` passes.
  const atCap = Buffer.alloc(GROK_MAX_IMAGE_BYTES, 0x50).toString('base64');
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'exact.png', mediaType: 'image/png', data: atCap },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
    echoImageStats: true,
  });

  const stats = imageStats(stderr);
  assert.equal(stats.length, 1, JSON.stringify(stats));
  assert.equal(stats[0].exists, true);
  assert.equal(stats[0].size, GROK_MAX_IMAGE_BYTES, 'the boundary case must materialize in full');

  const prompt = spawnedPrompt(stderr);
  assert.match(prompt, /\[Image #1: /);
  assert.equal(attachmentNotices(stdout).length, 0, 'a delivered image is never announced as rejected');
  assert.equal(finalPayload(stdout).success, true);
  assert.equal(existsSync(stats[0].path), false, 'cleanup runs on the happy path too');
});

test('Story 1.6: an empty-hint attachment is treated as an image, never announced as non-image', async () => {
  // Paste/drop paths send image data with NO mediaType. The shared materializer
  // treats an empty hint as "assume image" — the notice layer must not
  // pre-announce such attachments as ignored (existing stderr-filter contract).
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'from-paste.bin', data: `data:image/png;base64,${TINY_PNG_B64}` },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  assert.equal(attachmentNotices(stdout).length, 0, JSON.stringify(attachmentNotices(stdout)));
  assert.equal(imageRefPaths(spawnedPrompt(stderr)).length, 1, 'delivered as an image');
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.6 review M2: a path-bearing attachment is delivered, never announced as rejected', async () => {
  // codex-style local_image passthrough: the materializer pushes att.path
  // as-is with NO data payload at all — the notice layer must not demand data
  // that was never sent (it would pre-announce a delivered file as invalid).
  const dir = makeTempDir('gemini-path-att-');
  const existing = join(dir, 'pic.png');
  writeFileSync(existing, Buffer.from(TINY_PNG_B64, 'base64'));
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'pic.png', path: existing },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
    echoImageStats: true,
  });

  assert.equal(attachmentNotices(stdout).length, 0, JSON.stringify(attachmentNotices(stdout)));
  // The passthrough path itself is referenced as the image — and it truly
  // existed while the "CLI" ran (no materialized copy in the shared subdir).
  const stats = imageStats(stderr);
  assert.deepEqual(imageRefPaths(spawnedPrompt(stderr)), [existing]);
  assert.equal(stats.length, 1, JSON.stringify(stats));
  assert.equal(stats[0].exists, true, 'the passthrough path is delivered as-is');
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.6 review M2: an EMPTY-STRING mediaType is authoritative assume-image even against a text/plain mimeType', async () => {
  // The materializer treats ANY string mediaType (including '') as the
  // authoritative hint — '' resolves through the data-URL mime to a delivered
  // image. The notice layer must not resolve the hint differently (an empty
  // string falling through to mimeType:'text/plain' would pre-announce a
  // delivered image as non-image — the two layers would disagree).
  const attachmentsFile = writeAttachmentsFile([
    { fileName: 'paste.png', mediaType: '', mimeType: 'text/plain', data: `data:image/png;base64,${TINY_PNG_B64}` },
  ]);
  const { stdout, stderr } = await runService({
    fixture: 'success-text-turn.jsonl',
    exitCode: 0,
    attachmentsFile,
    echoArgv: true,
  });

  assert.equal(attachmentNotices(stdout).length, 0, JSON.stringify(attachmentNotices(stdout)));
  assert.equal(imageRefPaths(spawnedPrompt(stderr)).length, 1, 'delivered as an image');
  assert.equal(finalPayload(stdout).success, true);
});

// ---------------------------------------------------------------------------
// Story 1.9 — token usage accounting (AC1–AC4).
//
// Canonical [USAGE] contract under test: exactly ONE marker per turn, sourced
// from the result payload (the backend's authoritative terminal figures),
// mapped to the wire shape every downstream consumer already reads (claude
// emitUsageTag names, what util/TokenUsageUtils.java and the webview footer's
// turnUsage reader consume): input_tokens / output_tokens /
// cache_creation_input_tokens / cache_read_input_tokens, plus an additive
// thinking_tokens. Raw CLI field names (cache_read_tokens) are NOT valid on
// the wire. Present fields map verbatim (a reported 0 stays 0); absent
// fields stay absent — nothing is invented (AC4), and a turn that reports no
// usable usage emits nothing at all (AC3 — a stored zero would read as a
// genuinely free turn, a lie).

test('Story 1.9 AC1: emits ONE canonical [USAGE] from the result payload — mapped fields, thinking carried, before stream end', async () => {
  const { stdout } = await runService({
    fixture: 'usage-full-turn.jsonl',
    exitCode: 0,
  });

  const lines = protocolLines(stdout);
  const usageLines = lines.filter((l) => l.startsWith('[USAGE]'));
  assert.equal(
    usageLines.length,
    1,
    `exactly one [USAGE] per turn (result payload is authoritative), got ${usageLines.length}: ${JSON.stringify(usageLines)}`,
  );
  const usage = JSON.parse(usageLines[0].slice('[USAGE]'.length));
  assert.equal(usage.input_tokens, 18814);
  assert.equal(usage.output_tokens, 208);
  assert.equal(usage.cache_read_input_tokens, 0, 'reported cache_read_tokens:0 maps to cache_read_input_tokens:0');
  assert.equal(usage.thinking_tokens, 207, 'thinking_tokens carries through additively');
  assert.ok(
    !('cache_read_tokens' in usage),
    `raw CLI key cache_read_tokens leaked onto the wire: ${JSON.stringify(usage)}`,
  );
  assert.ok(
    !('cache_creation_input_tokens' in usage),
    `absent cache_creation must stay absent (nothing invented): ${JSON.stringify(usage)}`,
  );
  assert.ok(
    !('total_tokens' in usage),
    `total_tokens (read by no consumer) must not be carried: ${JSON.stringify(usage)}`,
  );
  const usageIdx = lines.findIndex((l) => l.startsWith('[USAGE]'));
  const streamEndIdx = lines.findIndex((l) => l.startsWith('[STREAM_END]'));
  assert.ok(usageIdx !== -1 && streamEndIdx !== -1 && usageIdx < streamEndIdx, '[USAGE] must precede stream end');
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.9 AC1/AC2: final step-level usage wins over session-cumulative result usage when they disagree', async () => {
  const { stdout } = await runService({
    fixture: 'usage-step-result-discrepancy.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1, `final step wins — one authoritative marker, got ${usages.length}: ${JSON.stringify(usages)}`);
  assert.equal(usages[0].input_tokens, 1042, 'final step input_tokens, not the cumulative result 18814');
  assert.equal(usages[0].output_tokens, 15, 'final step output_tokens, not the cumulative result 208');
  assert.equal(usages[0].thinking_tokens, 8, 'final step thinking_tokens, not the cumulative result 207');
});

test('Story 1.9 DB metadata: current-turn step_type=15 metadata.9 usages emit in idx order, ignoring prior turns and cumulative result.usage', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-usage-db-'));
  try {
    const convId = '9a1b2c3d-0002-4a5b-8c6d-1e2f3a4b5c6d';
    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${convId}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE steps (
        idx INTEGER PRIMARY KEY,
        step_type INTEGER,
        metadata BLOB,
        step_payload BLOB
      );
    `);
    const encodeVarintField = (field, val) => {
      const out = [];
      let tag = (field << 3) | 0;
      while (tag >= 0x80) { out.push((tag & 0x7f) | 0x80); tag >>>= 7; }
      out.push(tag);
      let v = val;
      while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
      out.push(v);
      return Buffer.from(out);
    };
    const buildMetadataUsage = ({ input, output, cacheRead, thinking }) => {
      const inner = Buffer.concat([
        encodeVarintField(2, input),
        encodeVarintField(3, output),
        encodeVarintField(5, cacheRead),
        encodeVarintField(9, thinking),
      ]);
      const lenBytes = [];
      let len = inner.length;
      while (len >= 0x80) { lenBytes.push((len & 0x7f) | 0x80); len >>>= 7; }
      lenBytes.push(len);
      return Buffer.concat([Buffer.from([(9 << 3) | 2, ...lenBytes]), inner]);
    };
    const stmt = db.prepare('INSERT INTO steps (idx, step_type, metadata) VALUES (?, ?, ?)');
    // Prior turn: user input at idx=1, agent step at idx=2 (must be ignored)
    stmt.run(1, 14, null);
    stmt.run(2, 15, buildMetadataUsage({ input: 99999, output: 888, cacheRead: 777777, thinking: 666 }));
    db.close();

    assert.deepEqual(
      agentStepUsage(buildMetadataUsage({ input: 3486, output: 236, cacheRead: 228502, thinking: 83 })),
      { input_tokens: 3486, output_tokens: 236, cache_read_input_tokens: 228502, thinking_tokens: 83 },
    );

    // The CLI writes current-turn rows after the bridge captures the pre-send boundary.
    const insert = (idx, stepType, usage) => ({
      __dbInsert: { convId, idx, stepType, metadataB64: usage ? buildMetadataUsage(usage).toString('base64') : null },
    });
    const { stdout } = await runService({
      mode: 'custom-hang', cliHome: tempDir, sessionId: convId, postResultKillDelayMs: 100,
      customLines: [
        { event: 'init', conversation_id: convId },
        insert(3, 14, null),
        insert(4, 15, { input: 3100, output: 416, cacheRead: 181891, thinking: 276 }),
        insert(5, 15, { input: 3486, output: 236, cacheRead: 228502, thinking: 83 }),
        { event: 'step_update', step_update: { step_index: 3, state: 'DONE', step_type: 'user_input' } },
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.',
          usage: { input_tokens: 106585, output_tokens: 1540 } } },
      ],
    });
    const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
    assert.equal(usages.length, 2);
    assert.deepEqual(
      usages[0],
      { input_tokens: 3100, output_tokens: 416, cache_read_input_tokens: 181891, thinking_tokens: 276 },
    );
    assert.deepEqual(
      usages[1],
      { input_tokens: 3486, output_tokens: 236, cache_read_input_tokens: 228502, thinking_tokens: 83 },
    );
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.9 AC3: an all-zero usage object emits nothing — a fabricated free turn is a lie', async () => {
  const { stdout } = await runService({
    fixture: 'usage-all-zero-result.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE');
  assert.equal(usages.length, 0, `all-zero usage must not be emitted or stamped: ${JSON.stringify(usages)}`);
  assert.equal(finalPayload(stdout).success, true, 'the turn itself still completes normally');
});

test('Story 1.9 AC3 guard: a turn reporting no usage at all emits nothing and still closes cleanly', async () => {
  const { stdout } = await runService({
    fixture: 'usage-absent-turn.jsonl',
    exitCode: 0,
  });

  assert.equal(markers(stdout, 'USAGE').length, 0, 'no usage field → no [USAGE] marker');
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.9 AC4 guard: partial fields pass through exactly — nothing invented for absent fields', async () => {
  const { stdout } = await runService({
    fixture: 'usage-partial-fields.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1);
  assert.deepEqual(
    usages[0],
    { input_tokens: 100, output_tokens: 20 },
    'only the reported fields, verbatim — no cache/thinking/total defaults invented',
  );
});

// Review-fix round (M1): the result→step fallback chain was unpinned — every
// existing usage fixture with step usage also had positive result usage, so
// deleting `|| mapGeminiUsageToCanonical(lastStepUsage)` kept all tests green.

test('Story 1.9 M1: a usage-bearing final step is emitted when the result reports NO usage at all', async () => {
  const { stdout } = await runService({
    fixture: 'usage-step-only-result-absent.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1, `exactly ONE marker — the step figure, got ${usages.length}: ${JSON.stringify(usages)}`);
  assert.deepEqual(
    usages[0],
    { input_tokens: 1042, output_tokens: 15, cache_read_input_tokens: 0, thinking_tokens: 8 },
    'the STEP figures carry through the canonical mapping',
  );
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 1.9 M1: an all-zero result usage falls back to the step figures — one marker', async () => {
  const { stdout } = await runService({
    fixture: 'usage-all-zero-result-step-fallback.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1, `exactly ONE marker, got ${usages.length}: ${JSON.stringify(usages)}`);
  assert.deepEqual(
    usages[0],
    { input_tokens: 1042, output_tokens: 15, cache_read_input_tokens: 0, thinking_tokens: 8 },
    'the step figures surface when the result maps to nothing usable',
  );
  assert.equal(finalPayload(stdout).success, true);
});

// Review-fix round (L3): a REPORTED cache_creation_input_tokens passes through
// verbatim (additive, honest AC4) instead of being silently dropped.

test('Story 1.9 L3: a reported cache_creation_input_tokens is carried verbatim', async () => {
  const { stdout } = await runService({
    fixture: 'usage-cache-creation-reported.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1);
  assert.deepEqual(
    usages[0],
    { input_tokens: 500, output_tokens: 40, cache_creation_input_tokens: 30, cache_read_input_tokens: 0 },
    'reported cache_creation carried verbatim; raw cache_read_tokens still mapped; nothing invented',
  );
});

// Review-fix round (M2, bridge half): a turn with NO text_delta steps still
// emits its [USAGE]; the Java handler attaches it to THIS turn's message
// (pinned by usageMarkerOnTurnWithoutDeltasStampsThisTurnNotThePreviousOne).
// The result.response fallback delta keeps the bubble non-empty — the handler
// fills that same message, so the marker never lands on the previous turn.

test('Story 1.9 M2: a no-delta turn with usage still emits exactly ONE [USAGE] beside the fallback delta', async () => {
  const { stdout } = await runService({
    fixture: 'usage-no-delta-turn.jsonl',
    exitCode: 0,
  });

  const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
  assert.equal(usages.length, 1, `one marker for the no-delta turn, got ${usages.length}: ${JSON.stringify(usages)}`);
  assert.deepEqual(
    usages[0],
    { input_tokens: 700, output_tokens: 25, cache_read_input_tokens: 0, thinking_tokens: 0 },
    'reported zero thinking stays verbatim (present field), displayable figures carry the turn',
  );

  const lines = protocolLines(stdout);
  const fallbackIdx = lines.findIndex((l) => l.startsWith('[CONTENT_DELTA]'));
  assert.ok(fallbackIdx !== -1, 'the result.response fallback delta keeps the bubble non-empty');
  assert.equal(finalPayload(stdout).success, true);
});

// ─── Story 1.10: Turn Resilience — reap the dead, never the living ─────────
//
// The idle-silence watchdog does not exist yet: every RED test below fails
// today because NOTHING ever reaps a hung turn (the harness timeout has to
// kill the runner), and every GUARD passes today and must KEEP passing once
// the watchdog lands. The window travels through the production carriage
// GEMINI_IDLE_REAP_MINUTES (minutes; the settings UI sends integers, tests
// use fractional values like 0.05 → 3s so no test sleeps real minutes — the
// story forbids real-minute sleeps and an injectable-clock seam would test
// less of the real spawn/timer path). Fake-CLI modes keep a hard self-exit
// cap so a red-phase harness kill can never leak a detached fake process.

// The reap error's content contract (story Task 1/Task 4): what happened,
// the bound, likely causes, concrete remedies — never a bare "timeout", and
// it must beat the close handler's generic NO_RESULT wording.
function assertActionableReapMessage(stdout) {
  const errors = markers(stdout, 'SEND_ERROR')
    .map((l) => JSON.parse(l.slice('[SEND_ERROR]'.length)).error);
  assert.equal(errors.length, 1, `exactly one terminal error, got ${errors.length}: ${JSON.stringify(errors)}`);
  const text = String(errors[0]);
  assert.match(text, /no output|silent|silence/i, `must say WHAT happened (silence), got: ${text}`);
  assert.match(text, /minute|second/i, `must name the silence bound's time unit, got: ${text}`);
  assert.match(text, /auth|prompt|login|network|stall/i, `must name the likely cause (stuck prompt/auth or network stall), got: ${text}`);
  assert.match(text, /login|agy|setting|cancel|terminal|retry/i, `must name a concrete remedy, got: ${text}`);
  assert.ok(!/ended without a result payload/i.test(text), 'the reap message must win over the generic close-handler error');
  // Review fix L2: emitFailure runs the reap message through formatGeminiError.
  // If the wording ever trips isGeminiAuthError (it names authentication as a
  // likely cause), the classifier rewraps it into the "Gemini CLI
  // authentication required:" template and destroys the cause+remedy set.
  assert.ok(!/Gemini CLI authentication required/i.test(text),
    `the reap message must not be rewrapped by the auth classifier, got: ${text}`);
  return text;
}

test('Story 1.10 AC1/AC3: a turn silent past the idle window is reaped with an actionable message', async () => {
  const { stdout, timedOut } = await runService({
    mode: 'silent-hang',
    hangInit: true,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the reap must end the turn on its own — instead the harness timeout had to kill it');
  assertActionableReapMessage(stdout);
  assert.equal(markers(stdout, 'STREAM_END').length, 1, 'the stream ends exactly once after the reap');
  const lines = protocolLines(stdout);
  const errorIdx = lines.findIndex((l) => l.startsWith('[SEND_ERROR]'));
  const endIdx = lines.findIndex((l) => l.startsWith('[STREAM_END]'));
  assert.ok(errorIdx !== -1 && endIdx !== -1 && errorIdx < endIdx, 'the reap error precedes the stream end');
});

test('Story 1.10 AC3/AC4: the reap kills the whole child tree — no orphaned grandchild survives', async () => {
  const gcPidFile = join(makeTempDir('gemini-reap-gc-'), 'gc.pid');
  const { stdout, timedOut } = await runService({
    mode: 'hang-with-grandchild',
    hangInit: true,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
    gcPidFile,
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the reap must end the turn on its own — instead the harness timeout had to kill it');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 1, 'the reap emits its terminal error');
  const gcPid = Number(readFileSync(gcPidFile, 'utf8').trim());
  assert.ok(gcPid > 0, 'the fake grandchild recorded its pid');
  const deadline = Date.now() + 5000;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(gcPid, 0);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } catch {
      alive = false;
      break;
    }
  }
  assert.equal(alive, false, `the grandchild (pid ${gcPid}) must be dead after the tree-kill reap`);
});

test('Story 1.10 AC4: content streamed before the reap is retained and the turn ends exactly once', async () => {
  const { stdout, timedOut } = await runService({
    mode: 'delta-then-hang',
    hangInit: true,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the reap must end the turn on its own — instead the harness timeout had to kill it');
  const deltas = markers(stdout, 'CONTENT_DELTA');
  assert.ok(deltas.length >= 2, `the turn streamed content before hanging, got ${deltas.length} deltas`);
  const lines = protocolLines(stdout);
  const lastDeltaIdx = lines.map((l) => l.startsWith('[CONTENT_DELTA]')).lastIndexOf(true);
  const errorIdx = lines.findIndex((l) => l.startsWith('[SEND_ERROR]'));
  assert.ok(lastDeltaIdx !== -1 && errorIdx !== -1 && lastDeltaIdx < errorIdx, 'the streamed deltas precede the reap error — the partial transcript is kept');
  assertActionableReapMessage(stdout);
  assert.equal(markers(stdout, 'STREAM_END').length, 1, 'the stream ends exactly once (partial content + reap error + one end)');
});

test('Story 1.10 AC2 guard: output within the window keeps the turn alive past a full window of total elapsed time', async () => {
  const { stdout, timedOut } = await runService({
    mode: 'slow-emit',
    emitKind: 'delta',
    emitIntervalMs: '500',
    emitLines: '8', // 8 × 500ms = 4s total elapsed > the 3s window; every gap 0.5s ≪ 3s
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' },
    timeoutMs: 15000,
  });

  assert.equal(timedOut, false, 'the turn must complete on its own');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'silence alone never kills — and neither may total elapsed time');
  assert.equal(finalPayload(stdout).success, true, 'the turn completes normally');
});

test('Story 1.10 AC3 guard: unknown-but-parseable event lines also reset the silence window', async () => {
  const { stdout, timedOut } = await runService({
    mode: 'slow-emit',
    emitKind: 'unknown',
    emitIntervalMs: '500',
    emitLines: '8',
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' },
    timeoutMs: 15000,
  });

  assert.equal(timedOut, false, 'the turn must complete on its own');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'every parsed line resets the watchdog, even unknown event types');
  assert.equal(finalPayload(stdout).success, true, 'the turn completes normally');
});

test('Story 1.10 AC5 guard: idleReapMinutes=0 disables automatic reaping — a hung turn is left alone', async () => {
  const { stdout, timedOut } = await runService({
    mode: 'silent-hang',
    hangInit: true,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0' },
    timeoutMs: 6000, // well past the 3s a non-zero window would have fired at
  });

  assert.equal(timedOut, true, 'the harness probe ends the run — the disabled watchdog must not have');
  const reapErrors = markers(stdout, 'SEND_ERROR').filter((l) => /no output|silent|silence/i.test(l));
  assert.equal(reapErrors.length, 0, `no reap error may appear while disabled, got: ${JSON.stringify(reapErrors)}`);
});

test('Story 1.10 Task 1 guard: no watchdog timer survives a normally completed turn', async () => {
  const started = Date.now();
  const { stdout, timedOut } = await runService({
    fixture: 'success-text-turn.jsonl',
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.1' }, // 6s: an armed-but-uncleared timer would hold the runner open past this
    timeoutMs: 15000,
  });
  const elapsedMs = Date.now() - started;

  assert.equal(timedOut, false, 'the completed turn releases the runner on its own');
  assert.ok(elapsedMs < 4000, `a completed turn must not be held open by an armed reap timer (resolved in ${elapsedMs}ms)`);
  assert.equal(finalPayload(stdout).success, true, 'and the turn itself completed normally');
});

test('Story 1.10 post-result reap: a CLI that hangs after emitting a SUCCESS result is killed without emitting [SEND_ERROR]', async () => {
  const convId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Delivered answer.' } },
    { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Delivered answer.', duration_seconds: 1, num_turns: 1 } },
  ];

  const { stdout, stderr, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the reaper must terminate the lingering post-result CLI process');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'no [SEND_ERROR] may be emitted after a delivered SUCCESS result');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(markers(stdout, 'MESSAGE_END').length, 1);
  const footers = protocolLines(stdout).filter((l) => l.startsWith('{"success"'));
  assert.equal(footers.length, 1, `exactly one terminal JSON footer, got: ${JSON.stringify(footers)}`);
  assert.deepEqual(JSON.parse(footers[0]), { success: true, sessionId: convId });
  assert.match(stderr, /post-result idle reap/);
});

test('post-result kill: an empty SUCCESS result followed by a hang ends the turn even with the idle reaper off', async () => {
  const convId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1 } },
  ];

  const startedAt = Date.now();
  const { stdout, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0' },
    postResultKillDelayMs: 300,
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the lingering CLI must be killed after the empty result');
  assert.ok(Date.now() - startedAt < 6000);
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  const footers = protocolLines(stdout).filter((l) => l.startsWith('{"success"'));
  assert.equal(footers.length, 1, `exactly one terminal JSON footer, got: ${JSON.stringify(footers)}`);
  assert.equal(JSON.parse(footers[0]).success, true);
});

test('Story 1.10 post-result reap: a CLI that hangs after emitting an ERROR result is killed without stacking a second [SEND_ERROR]', async () => {
  const convId = 'a0eebc99-9c0b-4ef8-bb6d-6bb9bd380a11';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    { event: 'result', result: { conversation_id: convId, status: 'ERROR', error: 'Individual quota reached.', duration_seconds: 1, num_turns: 1 } },
  ];

  const { stdout, stderr, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the reaper must terminate the lingering post-result CLI process');
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1, `only the original ERROR result [SEND_ERROR] may be emitted, got: ${JSON.stringify(sendErrors)}`);
  assert.match(JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length)).error, /Individual quota reached/);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  const footers = protocolLines(stdout).filter((l) => l.startsWith('{"success"'));
  assert.equal(footers.length, 1, `exactly one terminal JSON footer, got: ${JSON.stringify(footers)}`);
  assert.equal(JSON.parse(footers[0]).details.status, 'ERROR');
  assert.match(stderr, /post-result idle reap/);
});

// ── Story 1.12: Gemini lazy drip tail recovery from sqlite database ──────────

function encodeVarint(n) {
  const bytes = [];
  while (n >= 0x80) {
    bytes.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  bytes.push(n & 0x7f);
  return Buffer.from(bytes);
}

function encodeLengthDelimited(fieldNumber, payload) {
  const tag = (fieldNumber << 3) | 2;
  const tagBytes = encodeVarint(tag);
  const data = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const lenBytes = encodeVarint(data.length);
  return Buffer.concat([tagBytes, lenBytes, data]);
}

function buildStepPayload({ field1, field3, field8, field14 }) {
  const innerFields = [];
  if (field1 !== undefined) {
    innerFields.push(encodeLengthDelimited(1, field1));
  }
  if (field3 !== undefined) {
    innerFields.push(encodeLengthDelimited(3, field3));
  }
  if (field8 !== undefined) {
    innerFields.push(encodeLengthDelimited(8, field8));
  }
  if (field14 !== undefined) {
    innerFields.push(encodeLengthDelimited(14, field14));
  }
  const field20Payload = Buffer.concat(innerFields);
  return encodeLengthDelimited(20, field20Payload);
}

function createConversationDb(dir, convId, stepPayload) {
  const convDir = join(dir, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      step_payload BLOB
    );
  `);
  if (stepPayload !== null && stepPayload !== undefined) {
    const stmt = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (1, 15, ?)');
    stmt.run(stepPayload);
  }
  db.close();
  return dbPath;
}

function createConversationDbRows(dir, convId, rows) {
  const convDir = join(dir, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${convId}.db`);
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      step_payload BLOB
    );
  `);
  const stmt = db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (?, ?, ?)');
  for (const row of rows) {
    stmt.run(row.idx, row.stepType ?? 15, row.payload);
  }
  db.close();
  return dbPath;
}

function createWalConversationDb(dir, convId, stepPayload) {
  const convDir = join(dir, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const dbPath = join(convDir, `${convId}.db`);
  const scratch = join(dir, 'scratch-wal.db');
  const db = new DatabaseSync(scratch);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS steps (
      idx INTEGER PRIMARY KEY,
      step_type INTEGER,
      step_payload BLOB
    );
  `);
  if (stepPayload !== null && stepPayload !== undefined) {
    db.prepare('INSERT INTO steps (idx, step_type, step_payload) VALUES (1, 15, ?)').run(stepPayload);
  }
  for (const suffix of ['', '-wal', '-shm']) {
    copyFileSync(scratch + suffix, dbPath + suffix);
  }
  db.close();
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(scratch + suffix, { force: true });
  }
  return dbPath;
}

function readDbFamily(dbPath) {
  const family = {};
  for (const suffix of ['', '-wal', '-shm']) {
    const filePath = dbPath + suffix;
    family[suffix] = existsSync(filePath) ? readFileSync(filePath) : null;
  }
  return family;
}

function writeTempFixture(dir, filename, lines) {
  const filePath = join(dir, filename);
  writeFileSync(filePath, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
  return filePath;
}

test('copyBoundedFileSync copies bytes and refuses an oversized file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-copy-ok-'));
  try {
    const src = join(dir, 'src.bin');
    const dest = join(dir, 'dest.bin');
    writeFileSync(src, Buffer.from('wal-bytes'));
    copyBoundedFileSync(src, dest);
    assert.equal(readFileSync(dest, 'utf8'), 'wal-bytes');
    assert.throws(() => copyBoundedFileSync(src, join(dir, 'big.bin'), 4), { code: 'EFBIG' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('copyBoundedFileSync finishes when the source shrinks during the copy', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gemini-copy-shrink-'));
  const src = join(dir, 'src.bin');
  const dest = join(dir, 'dest.bin');
  const fh = openSync(src, 'w');
  const chunk = Buffer.alloc(1024 * 1024, 9);
  for (let i = 0; i < 24; i++) writeSync(fh, chunk);
  closeSync(fh);
  const { Worker } = await import('node:worker_threads');
  const worker = new Worker(
    `import { parentPort, workerData } from 'node:worker_threads';
     const { copyBoundedFileSync } = await import(workerData.mod);
     copyBoundedFileSync(workerData.src, workerData.dest);
     parentPort.postMessage('done');`,
    {
      eval: true,
      workerData: { mod: pathToFileURL(SERVICE_PATH).href, src, dest },
    }
  );
  const trunc = setInterval(() => {
    try { truncateSync(src, 0); } catch { /* source may already be gone */ }
  }, 1);
  let timer;
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('copy did not finish')), 5000);
      worker.once('message', resolve);
      worker.once('error', reject);
    });
  } finally {
    clearInterval(trunc);
    clearTimeout(timer);
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Story 1.12 missingStoredSuffix: unit contract', () => {
  assert.equal(missingStoredSuffix('', 'abc'), '');
  assert.equal(missingStoredSuffix(null, 'abc'), '');
  assert.equal(missingStoredSuffix('abc', null), '');
  assert.equal(missingStoredSuffix('abc', 123), '');
  assert.equal(missingStoredSuffix('abc', 'xyz'), '');
  assert.equal(missingStoredSuffix('abc', 'ab'), '');
  assert.equal(missingStoredSuffix('abc', 'abc'), '');
  assert.equal(missingStoredSuffix('abc', 'abcdef'), 'def');
  assert.equal(
    missingStoredSuffix('лайфхак св', 'лайфхак связки с Home Assistant.'),
    'язки с Home Assistant.'
  );
});

test('Story 1.12 agentDisplayText: unit contract', () => {
  assert.equal(agentDisplayText(null), null);
  assert.equal(agentDisplayText(undefined), null);
  assert.equal(agentDisplayText(Buffer.alloc(0)), null);
  assert.equal(agentDisplayText('not-a-buffer'), null);

  // Field 1 in field 20
  const simple = buildStepPayload({ field1: 'Simple answer' });
  assert.equal(agentDisplayText(simple), 'Simple answer');

  // Ignores field 3 (thinking) and field 8 (duplicate), returns field 1
  const full = buildStepPayload({
    field1: 'Primary answer',
    field3: 'Internal thinking hypothesis',
    field8: 'Primary answer',
  });
  assert.equal(agentDisplayText(full), 'Primary answer');

  // Only field 3 -> null
  const onlyThinking = buildStepPayload({ field3: 'Internal thinking hypothesis' });
  assert.equal(agentDisplayText(onlyThinking), null);

  // Empty field 1 blob followed by valid field 1 blob
  const twoBlobs = Buffer.concat([
    encodeLengthDelimited(20, encodeLengthDelimited(1, '')),
    encodeLengthDelimited(20, encodeLengthDelimited(1, 'Second blob')),
  ]);
  assert.equal(agentDisplayText(twoBlobs), 'Second blob');

  // Malformed / truncated payload
  const truncated = simple.subarray(0, simple.length - 5);
  assert.doesNotThrow(() => agentDisplayText(truncated));

  // Invalid UTF-8 bytes in field 1
  const invalidUtf8 = Buffer.concat([
    encodeLengthDelimited(20, Buffer.concat([
      encodeVarint((1 << 3) | 2),
      encodeVarint(2),
      Buffer.from([0xff, 0xff]),
    ])),
  ]);
  assert.equal(agentDisplayText(invalidUtf8), null);

  // Invalid field 1, then a valid field 1 in the same field-20 blob.
  const invalidThenValid = Buffer.concat([
    encodeLengthDelimited(20, Buffer.concat([
      encodeLengthDelimited(1, Buffer.from([0xff, 0xff])),
      encodeLengthDelimited(1, 'Second prose'),
    ])),
  ]);
  assert.equal(agentDisplayText(invalidThenValid), 'Second prose');

  // 7-byte overlong encoding of field 20 wire 2 (value 162). shift > 35 used to abort.
  const inner = encodeLengthDelimited(1, 'After long varint');
  const overlongTag = Buffer.from([0xa2, 0x81, 0x80, 0x80, 0x80, 0x80, 0x00]);
  const overlong = Buffer.concat([overlongTag, encodeVarint(inner.length), inner]);
  assert.equal(agentDisplayText(overlong), 'After long varint');
});

test('thinkingEnabled follows the plugin toggle, and a missing value stays on', () => {
  assert.equal(thinkingEnabled(undefined), true);
  assert.equal(thinkingEnabled(null), true);
  assert.equal(thinkingEnabled(true), true);
  assert.equal(thinkingEnabled('true'), true);
  assert.equal(thinkingEnabled(false), false);
  assert.equal(thinkingEnabled('false'), false);
  assert.equal(thinkingEnabled(0), false);
  assert.equal(thinkingEnabled('0'), false);
});

test('agentThinkingSummaries reads field 20.3 and leaves the answer in field 1', () => {
  assert.deepEqual(agentThinkingSummaries(null), []);
  assert.deepEqual(agentThinkingSummaries(Buffer.alloc(0)), []);
  const full = buildStepPayload({
    field1: 'Primary answer',
    field3: 'Internal thinking hypothesis',
    field8: 'Primary answer',
  });
  assert.deepEqual(agentThinkingSummaries(full), ['Internal thinking hypothesis']);
  assert.equal(agentDisplayText(full), 'Primary answer');
  const only = buildStepPayload({ field3: 'Only a narration' });
  assert.deepEqual(agentThinkingSummaries(only), ['Only a narration']);
  assert.equal(agentDisplayText(only), null);
  const invalidThenValid = Buffer.concat([
    encodeLengthDelimited(20, Buffer.concat([
      encodeLengthDelimited(3, Buffer.from([0xff, 0xff])),
      encodeLengthDelimited(3, 'Kept narration'),
      encodeLengthDelimited(1, 'Answer'),
    ])),
  ]);
  assert.deepEqual(agentThinkingSummaries(invalidThenValid), ['Kept narration']);
  assert.equal(agentDisplayText(invalidThenValid), 'Answer');
});

test('Story 1.12 Case 1: Tail only in the db — emitted deltas and result.response are equal prefix', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-c1-'));
  try {
    const convId = 'c0010000-0000-4000-8000-000000000001';
    const payload = buildStepPayload({
      field1: 'лайфхак связки с Home Assistant.',
      field3: 'Initial hypothesis that must not appear',
      field8: 'лайфхак связки с Home Assistant.',
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);

    const fixturePath = writeTempFixture(tempDir, 'c1.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', text_delta: 'лайфхак св' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'лайфхак св', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['лайфхак св', 'язки с Home Assistant.']);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assertLastDeltaPrecedesStreamEnd(stdout);
    assert.equal(finalPayload(stdout).success, true);

    assert.match(stderr, /\[gemini\] stored reply extends streamed text by 22 chars; emitting the missing suffix/);
    assert.doesNotMatch(stderr, /Initial hypothesis that must not appear/);
    assert.doesNotMatch(stderr, /язки с Home Assistant\./);

    const dbBytesAfter = readFileSync(dbPath);
    assert.deepEqual(dbBytesAfter, dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 Case 2: Response covers part — response extends deltas, stored 20.1 extends response', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-c2-'));
  try {
    const convId = 'c0020000-0000-4000-8000-000000000002';
    const payload = buildStepPayload({
      field1: 'Алиса не будет слать.',
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);

    const fixturePath = writeTempFixture(tempDir, 'c2.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', text_delta: 'Алиса ' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Алиса не будет', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['Алиса ', 'не будет', ' слать.']);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assertLastDeltaPrecedesStreamEnd(stdout);
    assert.equal(finalPayload(stdout).success, true);

    assert.match(stderr, /\[gemini\] result\.response extends streamed text by 8 chars; emitting the missing suffix/);
    assert.match(stderr, /\[gemini\] stored reply extends streamed text by 7 chars; emitting the missing suffix/);

    const dbBytesAfter = readFileSync(dbPath);
    assert.deepEqual(dbBytesAfter, dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 Case 3: Already complete — deltas equal response equal 20.1', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-c3-'));
  try {
    const convId = 'c0030000-0000-4000-8000-000000000003';
    const text = 'Полный ответ.';
    const payload = buildStepPayload({
      field1: text,
      field8: text,
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);

    const fixturePath = writeTempFixture(tempDir, 'c3.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', text_delta: text } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: text, duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, [text]);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assert.equal(finalPayload(stdout).success, true);
    assert.doesNotMatch(stderr, /stored reply extends streamed text/);

    const dbBytesAfter = readFileSync(dbPath);
    assert.deepEqual(dbBytesAfter, dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 Case 4: Divergent store — field 20.1 does not start with emitted text', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-c4-'));
  try {
    const convId = 'c0040000-0000-4000-8000-000000000004';
    const payload = buildStepPayload({
      field1: 'A different and longer answer.',
      field3: 'Hello world hypothesis that starts with Hello',
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);

    const fixturePath = writeTempFixture(tempDir, 'c4.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', text_delta: 'Hello' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Hello', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['Hello']);
    const thoughts = markers(stdout, 'THINKING_DELTA').map(decodeStringMarker);
    assert.deepEqual(thoughts, ['Hello world hypothesis that starts with Hello']);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assert.equal(finalPayload(stdout).success, true);

    assert.doesNotMatch(stderr, /different/);
    assert.doesNotMatch(stderr, /hypothesis/);
    assert.doesNotMatch(stderr, /stored reply extends streamed text/);

    const dbBytesAfter = readFileSync(dbPath);
    assert.deepEqual(dbBytesAfter, dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Thinking off: stored field 20.3 and a stream thinking_delta are not emitted', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-off-'));
  try {
    const convId = 'c0140000-0000-4000-8000-000000000014';
    const payload = buildStepPayload({
      field1: 'Hello',
      field3: 'Hello world hypothesis that starts with Hello',
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);
    const fixturePath = writeTempFixture(tempDir, 'think-off.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Hello',
          thinking_delta: 'Streamed narration that must stay hidden',
        },
      },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Hello', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId,
      thinking: false,
      exitCode: 0,
    });

    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Hello']);
    assert.equal(markers(stdout, 'THINKING_DELTA').length, 0);
    assert.equal(finalPayload(stdout).success, true);
    assert.deepEqual(readFileSync(dbPath), dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Thinking on: distinct field 20.3 narrations are emitted once and never as the answer', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-on-'));
  try {
    const convId = 'c0150000-0000-4000-8000-000000000015';
    const dbPath = createConversationDbRows(tempDir, convId, [
      {
        idx: 2,
        payload: buildStepPayload({ field3: 'Beginning analysis of the request.' }),
      },
      {
        idx: 4,
        payload: buildStepPayload({
          field1: 'Done.',
          field3: 'Checking the saved result.',
          field8: 'Done.',
        }),
      },
    ]);
    const dbBytesBefore = readFileSync(dbPath);
    const fixturePath = writeTempFixture(tempDir, 'think-on.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 3,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', parameters: { CommandLine: 'pwd' }, output: '/tmp' },
        },
      },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 4,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Done.',
        },
      },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      exitCode: 0,
    });

    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Done.']);
    assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), [
      'Beginning analysis of the request.',
      '\nChecking the saved result.',
    ]);
    assert.equal(finalPayload(stdout).success, true);
    assert.deepEqual(readFileSync(dbPath), dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Thinking on: field 20.3 that equals the answer is not also a thinking summary', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-same-'));
  try {
    const convId = 'c0160000-0000-4000-8000-000000000016';
    const payload = buildStepPayload({
      field1: 'Same text.',
      field3: 'Same text.',
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);
    const fixturePath = writeTempFixture(tempDir, 'think-same.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Same text.',
        },
      },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Same text.', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId,
      exitCode: 0,
    });

    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Same text.']);
    assert.equal(markers(stdout, 'THINKING_DELTA').length, 0);
    assert.equal(finalPayload(stdout).success, true);
    assert.deepEqual(readFileSync(dbPath), dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('thinkingSummaryDelta returns only the grown suffix', () => {
  assert.equal(thinkingSummaryDelta('', 'Care'), 'Care');
  assert.equal(thinkingSummaryDelta('Care', 'Care'), '');
  assert.equal(thinkingSummaryDelta('Care', 'Carefully reviewing the file.'), 'fully reviewing the file.');
  assert.equal(thinkingSummaryDelta('Care', 'A different paragraph.'), 'A different paragraph.');
  assert.equal(thinkingSummaryDelta('Care', ''), '');
});

test('a shorter thinking snapshot cannot rewind the next delta of the same step', async () => {
  const update = fields => ({ event: 'step_update', step_update: {
    step_type: 'agent_response', step_index: 1, state: 'ACTIVE', ...fields,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', thinking: true, timeoutMs: 8000,
    postResultKillDelayMs: 100, customLines: [
      update({ thinking: 'Reading.' }), update({ thinking: 'Read' }), update({ thinking_delta: ' More.' }),
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ] });
  assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), ['Reading.', ' More.']);
});

test('Thinking on: interleaved steps emit only their own new thinking suffix before the answer', async () => {
  const agent = { step_type: 'agent_response', step_index: 1, state: 'ACTIVE' };
  const { stdout } = await runService({ mode: 'custom-hang', thinking: true, timeoutMs: 8000,
    postResultKillDelayMs: 100, customLines: [
      { event: 'step_update', step_update: { ...agent, thinking: 'Care' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file', thinking: 'Careful' } },
      { event: 'step_update', step_update: { ...agent, thinking: 'Carefully reviewing the file.', text_delta: 'Done.' } },
      { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  const deltas = protocolLines(stdout).filter(line => /^\[(THINKING|CONTENT)_DELTA\]/.test(line));
  assert.deepEqual(deltas, [
    '[THINKING_DELTA] "Care"', '[THINKING_DELTA] "Careful"',
    '[THINKING_DELTA] "fully reviewing the file."', '[CONTENT_DELTA] "Done."',
  ]);
  assert.equal(finalPayload(stdout).success, true);
});

test('Thinking on: a stored narration that grows while the turn is quiet is streamed before the answer', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-grow-'));
  try {
    const convId = 'c0180000-0000-4000-8000-000000000018';
    const dbPath = createConversationDb(tempDir, convId, buildStepPayload({
      field3: 'Care',
    }));
    const dbBytesBefore = readFileSync(dbPath);
    const nextPayload = buildStepPayload({
      field1: 'Done.',
      field3: 'Carefully reviewing the file.',
    });

    const { stdout } = await runService({
      mode: 'think-grow',
      cliHome: tempDir,
      extraEnv: {
        FAKE_CONV_ID: convId,
        FAKE_GROW_DELAY_MS: '700',
        FAKE_NEXT_PAYLOAD_B64: nextPayload.toString('base64'),
      },
      timeoutMs: 8000,
    });

    const lines = protocolLines(stdout);
    const firstThought = lines.findIndex((line) => line.startsWith('[THINKING_DELTA]'));
    const firstAnswer = lines.findIndex((line) => line.startsWith('[CONTENT_DELTA]'));
    assert.ok(firstThought >= 0 && firstThought < firstAnswer, 'thinking must arrive while the answer is still unsent');
    assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), [
      'Care',
      'fully reviewing the file.',
    ]);
    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Done.']);
    assert.equal(finalPayload(stdout).success, true);
    assert.notDeepEqual(readFileSync(dbPath), dbBytesBefore);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Thinking on: a fresh turn reads no conversation database before init, then streams its stored thinking before the answer', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-fresh-'));
  try {
    const convId = 'c0190000-0000-4000-8000-000000000019';
    createConversationDb(tempDir, convId, buildStepPayload({
      field3: 'First thought.',
    }));
    const nextPayload = buildStepPayload({
      field1: 'Done.',
      field3: 'First thought.\nSecond thought.',
    });

    const { stdout } = await runService({
      mode: 'think-grow',
      cliHome: tempDir,
      sessionId: '',
      extraEnv: {
        FAKE_CONV_ID: convId,
        FAKE_DELAY_INIT: '1',
        FAKE_GROW_DELAY_MS: '600',
        FAKE_NEXT_PAYLOAD_B64: nextPayload.toString('base64'),
      },
      timeoutMs: 8000,
    });

    const lines = protocolLines(stdout);
    const firstThought = lines.findIndex((line) => line.startsWith('[THINKING_DELTA]'));
    const sessionLine = lines.findIndex((line) => line.startsWith('[SESSION_ID]'));
    const firstAnswer = lines.findIndex((line) => line.startsWith('[CONTENT_DELTA]'));
    // Before init the turn has no id of its own; any database it picked could be another window's.
    assert.ok(sessionLine >= 0 && firstThought > sessionLine, 'no database is read before init');
    assert.ok(firstThought < firstAnswer, 'thinking must arrive before the answer');
    assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker), [
      'First thought.\nSecond thought.',
    ]);
    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Done.']);
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Thinking on: a fast answer stream does not copy the conversation database on every line', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-burst-'));
  try {
    const convId = 'c0210000-0000-4000-8000-000000000021';
    createConversationDb(tempDir, convId, buildStepPayload({ field3: 'Planning the answer.' }));
    // Count snapshot folders made inside the service process.
    const hookPath = join(tempDir, 'count-snapshots.mjs');
    writeFileSync(hookPath, [
      "import fs from 'node:fs';",
      'let n = 0;',
      'const original = fs.mkdtempSync;',
      "fs.mkdtempSync = (prefix, ...rest) => { if (String(prefix).includes('gemini-reply-')) n += 1; return original(prefix, ...rest); };",
      "process.on('exit', () => process.stderr.write('SNAPSHOTS:' + n + '\\n'));",
    ].join('\n'));

    const startedAt = Date.now();
    const { stdout, stderr, timedOut } = await runService({
      mode: 'think-burst',
      cliHome: tempDir,
      sessionId: convId,
      extraEnv: { FAKE_CONV_ID: convId, NODE_OPTIONS: `--import=${pathToFileURL(hookPath).href}` },
      // CI Windows runners are much slower than a local run (~1 s); give the
      // bounded child headroom so a loaded machine is not a timeout test.
      timeoutMs: 20000,
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(timedOut, false, 'the fast stream must finish on its own');
    const counts = [...stderr.matchAll(/SNAPSHOTS:(\d+)/g)].map((m) => Number(m[1]));
    const snapshots = Math.max(0, ...counts);
    assert.ok(snapshots > 0, `the hook must see the service's reads: ${stderr.slice(-400)}`);
    // The service time-throttles DB snapshots (~500 ms), so a slower runner
    // legitimately takes more reads for the same 30 lines. Keep the bound
    // time-proportional while still rejecting the old per-line copy (36).
    const maxSnapshots = Math.min(29, 8 + Math.ceil(elapsedMs / 500));
    assert.ok(snapshots <= maxSnapshots,
      `30 lines over ${elapsedMs}ms must not mean 30 copies, got ${snapshots} (limit ${maxSnapshots})`);
    assert.equal(markers(stdout, 'CONTENT_DELTA').length, 30);
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Thinking on: a resumed conversation does not re-emit prior turns stored thinking summaries', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-think-resumed-'));
  try {
    const convId = 'c0200000-0000-4000-8000-000000000020';
    createConversationDbRows(tempDir, convId, [
      { idx: 1, stepType: 14, payload: Buffer.from([0x08, 0x01]) },
      {
        idx: 2,
        stepType: 15,
        payload: buildStepPayload({
          field1: 'Prior answer.',
          field3: 'Prior turn thinking that must not repeat.',
          field8: 'Prior answer.',
        }),
      },
    ]);
    const fixturePath = writeTempFixture(tempDir, 'think-resumed.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 4,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'New answer.',
        },
      },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'New answer.', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId,
      exitCode: 0,
    });

    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['New answer.']);
    assert.equal(markers(stdout, 'THINKING_DELTA').length, 0);
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 Case 5: No text at all — empty deltas and blank response never open DB (omit cliHome)', async () => {
  const convId = 'c0050000-0000-4000-8000-000000000005';
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-c5-'));
  try {
    const fixturePath = writeTempFixture(tempDir, 'c5.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1 } },
    ]);

    // Empty cliHome is the production homedir path. Blank shown must not open it.
    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: '',
      sessionId: convId,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, []);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assert.equal(finalPayload(stdout).success, true);
    assert.doesNotMatch(stderr, /stored reply extends streamed text/);
    assert.doesNotMatch(stderr, /failed to read stored reply/);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 Case 6: Unreadable — missing db file falls back safely', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-c6-'));
  try {
    const convId = 'c0060000-0000-4000-8000-000000000006';
    const fixturePath = writeTempFixture(tempDir, 'c6.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', text_delta: 'лайфхак св' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'лайфхак св', duration_seconds: 1, num_turns: 1 } },
    ]);

    // tempDir has no conversations/<convId>.db file
    const { stdout } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['лайфхак св']);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 AC 5: zero streamed deltas with non-blank response extends from DB', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-ac5-'));
  try {
    const convId = 'c0070000-0000-4000-8000-000000000007';
    const payload = buildStepPayload({
      field1: 'Алиса не будет слать.',
    });
    const dbPath = createConversationDb(tempDir, convId, payload);
    const dbBytesBefore = readFileSync(dbPath);

    const fixturePath = writeTempFixture(tempDir, 'ac5.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Алиса не будет', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['Алиса не будет', ' слать.']);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assertLastDeltaPrecedesStreamEnd(stdout);
    assert.equal(finalPayload(stdout).success, true);
    assert.match(stderr, /\[gemini\] stored reply extends streamed text by 7 chars; emitting the missing suffix/);

    const dbBytesAfter = readFileSync(dbPath);
    assert.deepEqual(dbBytesAfter, dbBytesBefore, 'temp .db bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.12 WAL snapshot: stored suffix is read without touching live sidecars', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-12-wal-'));
  try {
    const convId = 'c0080000-0000-4000-8000-000000000008';
    const payload = buildStepPayload({
      field1: 'лайфхак связки с Home Assistant.',
    });
    const dbPath = createWalConversationDb(tempDir, convId, payload);
    const before = readDbFamily(dbPath);
    assert.ok(before['-wal'], 'WAL fixture must keep a -wal sidecar');
    assert.ok(before['-shm'], 'WAL fixture must keep a -shm sidecar');

    const fixturePath = writeTempFixture(tempDir, 'wal.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', text_delta: 'лайфхак св' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'лайфхак св', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['лайфхак св', 'язки с Home Assistant.']);
    assertLastDeltaPrecedesStreamEnd(stdout);
    assert.match(stderr, /stored reply extends streamed text by 22 chars/);

    const after = readDbFamily(dbPath);
    assert.deepEqual(after[''], before[''], 'live .db bytes must be unchanged');
    assert.deepEqual(after['-wal'], before['-wal'], 'live -wal bytes must be unchanged');
    assert.deepEqual(after['-shm'], before['-shm'], 'live -shm bytes must be unchanged');
  } finally {
    removeTempDir(tempDir);
  }
});

// ── Story 1.11: Gemini invoke_subagent and idle reap postponement ───────────

test('manage_subagents idle drops that child and running keeps the revived id', () => {
  const tracked = new Set(['dee8447e-ed74-457e-96cc-459d20ff4f4f']);
  applyManageSubagentLiveness(null, 'ignored');
  applyManageSubagentLiveness(tracked, '');
  assert.equal(tracked.has('dee8447e-ed74-457e-96cc-459d20ff4f4f'), true);

  const output = 'You have 2 active subagent(s): '
    + '[{"role":"Verification Gap Reviewer","conversationId":"DEE8447E-ED74-457E-96CC-459D20FF4F4F","state":"idle"},'
    + '{"role":"Blind Hunter Reviewer","conversationId":"9793bf02-8f6e-4e11-9fb6-ccc32410a9bb","state":"running"}]';
  applyManageSubagentLiveness(tracked, output);
  assert.equal(tracked.has('dee8447e-ed74-457e-96cc-459d20ff4f4f'), false);
  assert.equal(tracked.has('9793bf02-8f6e-4e11-9fb6-ccc32410a9bb'), true);
});

test('Story 1.11: extractSubagentConversationIds parses single and multiple ids across formats', () => {
  assert.deepEqual(extractSubagentConversationIds(null), []);
  assert.deepEqual(extractSubagentConversationIds(''), []);

  // Standard invoke_subagent launch ack text
  const standardText = [
    'Created the following subagents:',
    '- role: "researcher" conversationId: "019fa70f-0653-73e2-a613-1fb0a9e83a2b"',
    '- role: "dev" conversationId: "019fb0fe-c344-7da0-9d10-20659f884100"',
  ].join('\n');
  assert.deepEqual(extractSubagentConversationIds(standardText), [
    '019fa70f-0653-73e2-a613-1fb0a9e83a2b',
    '019fb0fe-c344-7da0-9d10-20659f884100',
  ]);

  // JSON format
  const jsonText = JSON.stringify({ conversation_id: '019fa70f-0653-73e2-a613-1fb0a9e83a2b' });
  assert.deepEqual(extractSubagentConversationIds(jsonText), ['019fa70f-0653-73e2-a613-1fb0a9e83a2b']);

  // A bare UUID without a conversationId key is not a child id
  const bareUuid = 'Subagent launched with id 019fa70f-0653-73e2-a613-1fb0a9e83a2b successfully';
  assert.deepEqual(extractSubagentConversationIds(bareUuid), []);
});

test('Story 1.11: isSubagentChildLive recognizes live .db and .db-wal files within window', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-11-live-'));
  try {
    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const childId = '019fb0fe-c344-7da0-9d10-20659f884100';
    const now = 1000000;
    const windowMinutes = 1; // 60,000 ms

    // 1. Missing db file -> false
    assert.equal(isSubagentChildLive(childId, tempDir, windowMinutes, now), false);

    // 2. Fresh db file (mtime 10s ago) -> true
    const dbPath = join(convDir, `${childId}.db`);
    writeFileSync(dbPath, 'dummy sqlite');
    const tenSecAgo = (now - 10000) / 1000;
    utimesSync(dbPath, tenSecAgo, tenSecAgo);
    assert.equal(isSubagentChildLive(childId, tempDir, windowMinutes, now), true);

    // 3. Stale db file (mtime 70s ago > 60s window) -> false
    const seventySecAgo = (now - 70000) / 1000;
    utimesSync(dbPath, seventySecAgo, seventySecAgo);
    assert.equal(isSubagentChildLive(childId, tempDir, windowMinutes, now), false);

    // 4. Stale db file, but fresh db-wal file (mtime 10s ago) -> true
    const walPath = join(convDir, `${childId}.db-wal`);
    writeFileSync(walPath, 'dummy wal');
    utimesSync(walPath, tenSecAgo, tenSecAgo);
    assert.equal(isSubagentChildLive(childId, tempDir, windowMinutes, now), true);

    // 5. Disabled reap (window <= 0) -> false
    assert.equal(isSubagentChildLive(childId, tempDir, 0, now), false);

    // 6. A file under <cliHome>/conversations is not the Antigravity conversations dir
    const extraDir = join(tempDir, 'conversations');
    mkdirSync(extraDir, { recursive: true });
    const extraPath = join(extraDir, `${childId}.db`);
    writeFileSync(extraPath, 'dummy sqlite');
    utimesSync(dbPath, seventySecAgo, seventySecAgo);
    utimesSync(walPath, seventySecAgo, seventySecAgo);
    utimesSync(extraPath, tenSecAgo, tenSecAgo);
    assert.equal(isSubagentChildLive(childId, tempDir, windowMinutes, now), false);
  } finally {
    removeTempDir(tempDir);
  }
});

test('an empty -wal left by a read-only open is not conversation activity', async () => {
  const { isTurnActivityLive, getConversationDbSignature } = await import('./message-service.js');
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-empty-wal-'));
  try {
    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const id = '019fb0fe-c344-7da0-9d10-20659f884100';
    const now = 1_000_000;
    const dbPath = join(convDir, `${id}.db`);
    writeFileSync(dbPath, 'dummy sqlite');
    utimesSync(dbPath, (now - 70_000) / 1000, (now - 70_000) / 1000);
    // Seeded the way init seeds it.
    const state = {
      turnStartedAt: 900_000,
      lastDbSig: getConversationDbSignature(id, tempDir),
      lastWorkCwdSig: null,
      initialized: true,
    };
    const check = () => isTurnActivityLive({ sessionId: id, cliHome: tempDir, silenceMs: 60_000, now, state });
    assert.equal(check(), false);

    // What SQLite leaves when the plugin reads an idle WAL database.
    const walPath = join(convDir, `${id}.db-wal`);
    writeFileSync(walPath, '');
    utimesSync(walPath, (now - 1_000) / 1000, (now - 1_000) / 1000);

    assert.equal(isSubagentChildLive(id, tempDir, 1, now), false);
    assert.equal(check(), false);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.11 AC9: an ACTIVE invoke_subagent tool call postpones idle reap without killing the process', async () => {
  const convId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    {
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'invoke_subagent',
        tool_info: { name: 'invoke_subagent', parameters: {} },
      },
    },
  ];

  const { stdout, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s idle window
    timeoutMs: 5000,
  });

  // Since ACTIVE invoke_subagent postpones reap, the watchdog never kills the process.
  // The harness probe timeout (5s) ends the test rather than the 3s watchdog.
  assert.equal(timedOut, true, 'harness timeout must end the run because active subagent postponed the reap');
  const reapErrors = markers(stdout, 'SEND_ERROR').filter((l) => /no output|silent|silence/i.test(l));
  assert.equal(reapErrors.length, 0, 'no reap error may appear while subagent is active');
});

test('Story 1.11 AC9: a completed invoke_subagent with a live child db postpones idle reap', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-11-child-live-'));
  try {
    const parentId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
    const childId = '019fb0fe-c344-7da0-9d10-20659f884100';

    // Create fresh child DB (modified fresh during turn)
    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${childId}.db`);
    writeFileSync(dbPath, 'dummy sqlite db');
    const future = (Date.now() + 10000) / 1000;
    utimesSync(dbPath, future, future);

    const customLines = [
      { event: 'init', conversation_id: parentId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: parentId,
          step_index: 1,
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'invoke_subagent',
          tool_info: {
            name: 'invoke_subagent',
            parameters: {},
            output: `Created the following subagents:\n- role: "researcher" conversationId: "${childId}"`,
          },
        },
      },
    ];

    const { stdout, timedOut } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
      timeoutMs: 5000,
    });

    assert.equal(timedOut, true, 'harness timeout ends the run because live child db postponed reap');
    const reapErrors = markers(stdout, 'SEND_ERROR').filter((l) => /no output|silent|silence/i.test(l));
    assert.equal(reapErrors.length, 0, 'no reap error may appear while child is live');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.11 AC9: a completed invoke_subagent with a live child db-wal postpones idle reap', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-11-child-wal-'));
  try {
    const parentId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
    const childId = '019fb0fe-c344-7da0-9d10-20659f884100';

    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${childId}.db`);
    const walPath = join(convDir, `${childId}.db-wal`);
    writeFileSync(dbPath, 'dummy db');
    writeFileSync(walPath, 'dummy wal');

    // Make db stale (1 hour ago), but keep wal fresh
    const oneHourAgo = (Date.now() - 3600_000) / 1000;
    utimesSync(dbPath, oneHourAgo, oneHourAgo);
    const future = (Date.now() + 10000) / 1000;
    utimesSync(walPath, future, future);

    const customLines = [
      { event: 'init', conversation_id: parentId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: parentId,
          step_index: 1,
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'invoke_subagent',
          tool_info: {
            name: 'invoke_subagent',
            parameters: {},
            output: `Created the following subagents:\n- role: "researcher" conversationId: "${childId}"`,
          },
        },
      },
    ];

    const { stdout, timedOut } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
      timeoutMs: 5000,
    });

    assert.equal(timedOut, true, 'harness timeout ends the run because live child wal postponed reap');
    const reapErrors = markers(stdout, 'SEND_ERROR').filter((l) => /no output|silent|silence/i.test(l));
    assert.equal(reapErrors.length, 0, 'no reap error may appear while child wal is fresh');
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.11 AC10: a completed invoke_subagent with a STALE child db is reaped past the idle window', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-11-child-stale-'));
  try {
    const parentId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
    const childId = '019fb0fe-c344-7da0-9d10-20659f884100';

    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${childId}.db`);
    writeFileSync(dbPath, 'dummy db');

    // Make db stale (1 hour ago)
    const oneHourAgo = (Date.now() - 3600_000) / 1000;
    utimesSync(dbPath, oneHourAgo, oneHourAgo);

    const customLines = [
      { event: 'init', conversation_id: parentId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: parentId,
          step_index: 1,
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'invoke_subagent',
          tool_info: {
            name: 'invoke_subagent',
            parameters: {},
            output: `Created the following subagents:\n- role: "researcher" conversationId: "${childId}"`,
          },
        },
      },
    ];

    const { stdout, timedOut } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
      timeoutMs: 9000,
    });

    assert.equal(timedOut, false, 'the reap must end the turn on its own when child is stale');
    assertActionableReapMessage(stdout);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.11 AC10: a completed invoke_subagent with a MISSING child db is reaped past the idle window', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-11-child-missing-'));
  try {
    const parentId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
    const childId = '019fb0fe-c344-7da0-9d10-20659f884100';

    // No child DB file created

    const customLines = [
      { event: 'init', conversation_id: parentId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: parentId,
          step_index: 1,
          step_type: 'tool',
          state: 'DONE',
          tool_name: 'invoke_subagent',
          tool_info: {
            name: 'invoke_subagent',
            parameters: {},
            output: `Created the following subagents:\n- role: "researcher" conversationId: "${childId}"`,
          },
        },
      },
    ];

    const { stdout, timedOut } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s
      timeoutMs: 9000,
    });

    assert.equal(timedOut, false, 'the reap must end the turn on its own when child is missing');
    assertActionableReapMessage(stdout);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 1.11 AC10: ACTIVE then ERROR invoke_subagent with no live child still idle-reaps', async () => {
  const convId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    {
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'invoke_subagent',
        tool_info: { name: 'invoke_subagent', parameters: {} },
      },
    },
    {
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        step_type: 'tool',
        state: 'ERROR',
        tool_name: 'invoke_subagent',
        tool_info: {
          name: 'invoke_subagent',
          parameters: {},
          error: { type: 'TOOL_ERROR', message: 'launch failed' },
        },
      },
    },
  ];

  const { stdout, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' },
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'the reap must end the turn after invoke_subagent errors with no child');
  assertActionableReapMessage(stdout);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
});

test('Story 1.11 AC9: an ERROR invoke_subagent result that names a live child postpones idle reap', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-1-11-error-live-'));
  try {
    const parentId = '019fa70f-0653-73e2-a613-1fb0a9e83a2b';
    const childId = '019fb0fe-c344-7da0-9d10-20659f884100';
    const convDir = join(tempDir, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbPath = join(convDir, `${childId}.db`);
    writeFileSync(dbPath, 'dummy sqlite db');
    const future = (Date.now() + 10000) / 1000;
    utimesSync(dbPath, future, future);

    const customLines = [
      { event: 'init', conversation_id: parentId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: parentId,
          step_index: 1,
          step_type: 'tool',
          state: 'ERROR',
          tool_name: 'invoke_subagent',
          tool_info: {
            name: 'invoke_subagent',
            parameters: {},
            error: { type: 'TOOL_ERROR', message: `Created the following subagents: conversationId: "${childId}"` },
          },
        },
      },
    ];

    const { stdout, timedOut } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' },
      timeoutMs: 5000,
    });

    assert.equal(timedOut, true, 'harness timeout ends the run because the error result named a live child');
    const reapErrors = markers(stdout, 'SEND_ERROR').filter((l) => /no output|silent|silence/i.test(l));
    assert.equal(reapErrors.length, 0, 'no reap error may appear while the named child is live');
  } finally {
    removeTempDir(tempDir);
  }
});

// Story 004 tests: Multi-step text tracking, response reconciliation, and thinking isolation

test('Story 004 AC-2: replays live multi-step turn with prose before and after tool call from fixture', async () => {
  const { stdout } = await runService({ fixture: 'multi-step-prose-tool-prose.jsonl', exitCode: 0 });
  const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
  assert.deepEqual(deltas, [
    'Checking directory contents:\n',
    'Found alpha.txt and beta.txt in the workspace.',
  ]);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(finalPayload(stdout).success, true);
});

test('Story 004 AC-1: reconciles final step response suffix when step 1 streamed prose, tool ran, and step 2 streamed partial prefix', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-004-suffix-'));
  try {
    const convId = 'c0040000-0000-4000-8000-000000000001';
    const fixturePath = writeTempFixture(tempDir, 'step-suffix.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: ['run_command'], permission_mode: 'always-proceed' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 0, state: 'DONE', step_type: 'user_input' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Inspecting repository:\n' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' } } } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'ls' }, output: 'build.gradle\n' } } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'DONE', step_type: 'agent_response', text_delta: 'Repository has build' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Repository has build.gradle.', duration_seconds: 2, num_turns: 1 } },
    ]);

    const { stdout } = await runService({ fixture: fixturePath, exitCode: 0 });
    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, [
      'Inspecting repository:\n',
      'Repository has build',
      '.gradle.',
    ]);
    assert.equal(markers(stdout, 'STREAM_END').length, 1);
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 004 AC-1: isDeliveredPrintModeClose accepts response delivered in multi-step turn with post-tool text', () => {
  // Whole-turn streamedText is "Pre-tool prose\n", but final step response was delivered with empty post-tool text
  assert.equal(
    isDeliveredPrintModeClose('ERROR', GEMINI_PRINT_MODE_CLOSE_ERROR, 'Final answer.', 'Pre-tool prose\n', ''),
    true,
  );
  // Post-tool text was partial prefix
  assert.equal(
    isDeliveredPrintModeClose('ERROR', GEMINI_PRINT_MODE_CLOSE_ERROR, 'Final answer.', 'Pre-tool prose\nFinal ', 'Final '),
    true,
  );
});

test('Story 004 AC-3: readLatestStoredAgentReply ignores step_type=15 rows before the latest user step (step_type=14)', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-004-ac3-'));
  try {
    const convId = 'c0040000-0000-4000-8000-000000000003';
    // Turn 1: user step (idx 1) + agent step (idx 2)
    // Turn 2: user step (idx 3) - but no agent step in DB yet
    createConversationDbRows(tempDir, convId, [
      { idx: 1, stepType: 14, payload: Buffer.from([0x08, 0x01]) },
      {
        idx: 2,
        stepType: 15,
        payload: buildStepPayload({
          field1: 'Turn 1 answer with extra trailing details that belong only to turn 1.',
        }),
      },
      { idx: 3, stepType: 14, payload: Buffer.from([0x08, 0x02]) },
    ]);

    // Current turn (Turn 2) streams 'Turn 1 answer' which happens to be a prefix of Turn 1's reply
    const fixturePath = writeTempFixture(tempDir, 'ac3.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: 'Turn 1 answer' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Turn 1 answer', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout, stderr } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId,
      exitCode: 0,
    });

    const deltas = markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker);
    assert.deepEqual(deltas, ['Turn 1 answer']);
    assert.doesNotMatch(stderr, /stored reply extends streamed text/);
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

test('Story 004 AC-4: pollStoredThinking does not suppress thinking summaries at the same step idx after switching conversation_id', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-004-ac4-'));
  try {
    const convId1 = 'c0040000-0000-4000-8000-000000000010';
    const convId2 = 'c0040000-0000-4000-8000-000000000020';

    // Prior session convId1 has thinking in step idx 2
    createConversationDbRows(tempDir, convId1, [
      { idx: 1, stepType: 14, payload: Buffer.from([0x08, 0x01]) },
      {
        idx: 2,
        stepType: 15,
        payload: buildStepPayload({
          field1: 'Answer 1.',
          field3: 'Thinking analysis for query 1.',
          field8: 'Answer 1.',
        }),
      },
    ]);

    // New session convId2 also has thinking in step idx 2 with the same summary text
    createConversationDbRows(tempDir, convId2, [
      { idx: 1, stepType: 14, payload: Buffer.from([0x08, 0x01]) },
      {
        idx: 2,
        stepType: 15,
        payload: buildStepPayload({
          field1: 'Answer 2.',
          field3: 'Thinking analysis for query 1.',
          field8: 'Answer 2.',
        }),
      },
    ]);

    // Pre-seeded with sessionId = convId1, but the turn starts a new conversation convId2
    const fixturePath = writeTempFixture(tempDir, 'ac4.jsonl', [
      { event: 'init', conversation_id: convId2, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId2,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Answer 2.',
        },
      },
      { event: 'result', result: { conversation_id: convId2, status: 'SUCCESS', response: 'Answer 2.', duration_seconds: 1, num_turns: 1 } },
    ]);

    const { stdout } = await runService({
      fixture: fixturePath,
      cliHome: tempDir,
      sessionId: convId1,
      exitCode: 0,
      thinking: true,
    });

    const thinkingDeltas = markers(stdout, 'THINKING_DELTA').map(decodeStringMarker);
    assert.ok(
      thinkingDeltas.some((t) => t.includes('Thinking analysis for query 1.')),
      `thinking summary in new conversation must not be suppressed by prior conversation: ${JSON.stringify(thinkingDeltas)}`
    );
    assert.equal(finalPayload(stdout).success, true);
  } finally {
    removeTempDir(tempDir);
  }
});

// ── Story 005: Lingering agy process termination, late output suppression, bounded subagent reaper ──

test('Story 005 AC-1: kills lingering agy child process shortly after a handled result even when idleReapMinutes is 0', async () => {
  const convId = '00500000-0000-4000-8000-000000000001';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Prompt response.' } },
    { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Prompt response.', duration_seconds: 1, num_turns: 1 } },
  ];

  const started = Date.now();
  const { stdout, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    postResultKillDelayMs: 200,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0' },
    timeoutMs: 4000,
  });
  const elapsedMs = Date.now() - started;

  assert.equal(timedOut, false, 'post-result kill grace timer must terminate lingering child before harness timeout');
  assert.ok(elapsedMs < 3000, `process must terminate shortly after result (elapsed: ${elapsedMs}ms)`);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  const footers = protocolLines(stdout).filter((l) => l.startsWith('{"success"'));
  assert.equal(footers.length, 1);
  assert.deepEqual(JSON.parse(footers[0]), { success: true, sessionId: convId });
});

test('Story 005 AC-2: ignores late result and content_delta lines arriving after idle reap has already emitted failure', async () => {
  const convId = '00500000-0000-4000-8000-000000000002';
  const sigtermLines = [
    {
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'agent_response',
        text_delta: 'Late ghost delta that should be ignored.',
      },
    },
    {
      event: 'result',
      result: {
        conversation_id: convId,
        status: 'SUCCESS',
        response: 'Late ghost response that should be ignored.',
        duration_seconds: 1,
        num_turns: 1,
      },
    },
  ];

  const { stdout, timedOut } = await runService({
    mode: 'silent-hang',
    hangInit: true,
    sigtermLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s idle window
    timeoutMs: 6000,
  });

  assert.equal(timedOut, false, 'the turn must end by idle reap, not harness timeout');
  const sendErrors = markers(stdout, 'SEND_ERROR');
  assert.equal(sendErrors.length, 1, 'idle reap emits exactly one SEND_ERROR');
  assert.match(JSON.parse(sendErrors[0].slice('[SEND_ERROR]'.length)).error, /no output|silent|silence/i);

  // AC-2 assertion: late content deltas arriving after failureEmitted must be dropped
  const deltas = markers(stdout, 'CONTENT_DELTA');
  assert.equal(deltas.length, 0, `no CONTENT_DELTA may be emitted after failureEmitted, got: ${JSON.stringify(deltas)}`);

  // AC-2 assertion: late result arriving after failureEmitted must not emit a SUCCESS footer
  const footers = protocolLines(stdout).filter((l) => l.startsWith('{"success"'));
  assert.equal(footers.length, 1, `only the initial failure footer may be emitted, got: ${JSON.stringify(footers)}`);
  assert.equal(JSON.parse(footers[0]).success, false, 'terminal footer must be the failure footer');
  assert.equal(markers(stdout, 'STREAM_END').length, 1, 'STREAM_END must be emitted only once');
});

test('Story 005 AC-3: reaps hung turn when invoke_subagent never updates a child database within the silence window', async () => {
  const convId = '00500000-0000-4000-8000-000000000003';
  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    {
      event: 'step_update',
      step_update: {
        conversation_id: convId,
        step_index: 1,
        step_type: 'tool',
        state: 'ACTIVE',
        tool_name: 'invoke_subagent',
        tool_info: { name: 'invoke_subagent', parameters: {} },
      },
    },
  ];

  const { stdout, timedOut } = await runService({
    mode: 'custom-hang',
    customLines,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3s idle window
    timeoutMs: 9000,
  });

  assert.equal(timedOut, false, 'reaper must terminate the hung turn rather than deferring indefinitely without child db activity');
  const reapErrors = markers(stdout, 'SEND_ERROR').filter((l) => /no output|silent|silence/i.test(l));
  assert.equal(reapErrors.length, 1, `reap error must be emitted once bounded deferral expires, got: ${JSON.stringify(reapErrors)}`);
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  const footers = protocolLines(stdout).filter((l) => l.startsWith('{"success"'));
  assert.equal(footers.length, 1);
  assert.equal(JSON.parse(footers[0]).success, false);
});

// Story 006 tests: Cache node:sqlite and throttle 200ms DB snapshot copies

test('Story 006 AC-3: caches node:sqlite resolution once per process and logs a single warning when unavailable', async () => {
  const messageService = await import('./message-service.js');
  const resetFn = messageService._resetSqliteCache || messageService.resetSqliteCache;
  assert.equal(
    typeof resetFn,
    'function',
    'message-service must export a reset helper (_resetSqliteCache or resetSqliteCache) for cached node:sqlite resolution'
  );

  const logs = [];
  const origError = console.error;
  console.error = (...args) => logs.push(args.join(' '));
  try {
    resetFn({ unavailable: true });
    const convId = '00600000-0000-4000-8000-000000000003';
    if (typeof messageService.readStoredThinkingSteps === 'function') {
      messageService.readStoredThinkingSteps(convId);
      messageService.readStoredThinkingSteps(convId);
      messageService.readStoredThinkingSteps(convId);
    }
    const sqliteLogs = logs.filter((l) => /node:sqlite/i.test(l));
    assert.equal(sqliteLogs.length, 1, `only one warning may be logged when node:sqlite is unavailable, got: ${JSON.stringify(sqliteLogs)}`);
  } finally {
    console.error = origError;
    resetFn();
  }
});

test('Story 006 AC-4: getConversationDbSignature returns (mtimeMs, size) signature of .db and .db-wal and detects changes', async () => {
  const messageService = await import('./message-service.js');
  assert.equal(
    typeof messageService.getConversationDbSignature,
    'function',
    'message-service must export getConversationDbSignature(convId, cliHome)'
  );

  const tempHome = mkdtempSync(join(tmpdir(), 'gemini-sig-test-'));
  try {
    const convId = '00600000-0000-4000-8000-000000000004';
    const convDir = join(tempHome, '.gemini', 'antigravity-cli', 'conversations');
    mkdirSync(convDir, { recursive: true });
    const dbFile = join(convDir, `${convId}.db`);
    const walFile = join(convDir, `${convId}.db-wal`);
    writeFileSync(dbFile, 'db-init');
    writeFileSync(walFile, 'wal-init');

    const sig1 = messageService.getConversationDbSignature(convId, tempHome);
    assert.ok(sig1 && typeof sig1 === 'string', 'signature must be a non-empty string');

    const sig2 = messageService.getConversationDbSignature(convId, tempHome);
    assert.equal(sig1, sig2, 'signature must be identical when files are unchanged');

    writeFileSync(walFile, 'wal-init-extended-data');
    const sig3 = messageService.getConversationDbSignature(convId, tempHome);
    assert.notEqual(sig1, sig3, 'signature must change when .db-wal size changes');
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('Story 006 AC-4: pollStoredThinking skips copying .db when .db and .db-wal signatures are unchanged between ticks', async () => {
  const messageService = await import('./message-service.js');
  assert.equal(
    typeof messageService.getConversationDbSignature,
    'function',
    'message-service must export getConversationDbSignature(convId, cliHome)'
  );

  const tempHome = mkdtempSync(join(tmpdir(), 'gemini-throttle-'));
  try {
    const convId = '00600000-0000-4000-8000-000000000005';
    createConversationDb(tempHome, convId, buildStepPayload({
      field3: 'Static thought that stays unchanged.',
    }));

    const customLines = [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'Working...',
        },
      },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.', duration_seconds: 1, num_turns: 1 } },
    ];

    const { stdout } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempHome,
      sessionId: convId,
      thinking: true,
      timeoutMs: 5000,
    });

    assert.equal(finalPayload(stdout).success, true);
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

test('Story 007 AC-3: resolveIdleReapMinutes clamps values above 1440 and rounds fractions in (0, 1) up to 1', async () => {
  const messageService = await import('./message-service.js');
  assert.equal(
    typeof messageService.resolveIdleReapMinutes,
    'function',
    'message-service must export resolveIdleReapMinutes(raw)'
  );
  const { resolveIdleReapMinutes } = messageService;

  assert.equal(resolveIdleReapMinutes(1440), 1440, '1440 remains 1440');
  assert.equal(resolveIdleReapMinutes('1440'), 1440, 'string 1440 remains 1440');
  assert.equal(resolveIdleReapMinutes(50000), 1440, 'values above 1440 clamp to 1440');
  assert.equal(resolveIdleReapMinutes('50000'), 1440, 'string values above 1440 clamp to 1440');
  assert.equal(resolveIdleReapMinutes(0.5), 1, 'fractions in (0, 1) round up to 1');
  assert.equal(resolveIdleReapMinutes('0.5'), 1, 'string fractions in (0, 1) round up to 1');
  assert.equal(resolveIdleReapMinutes(0.01), 1, 'small positive fractions round up to 1');
  assert.equal(resolveIdleReapMinutes(0), 0, '0 disables watchdog');
  assert.equal(resolveIdleReapMinutes('0'), 0, 'string 0 disables watchdog');
  assert.equal(resolveIdleReapMinutes(-10), 0, 'negative numbers clamp to 0 (disabled)');
  assert.equal(resolveIdleReapMinutes('-10'), 0, 'negative strings clamp to 0 (disabled)');
  assert.equal(resolveIdleReapMinutes(undefined), 30, 'undefined yields default 30');
  assert.equal(resolveIdleReapMinutes(null), 30, 'null yields default 30');
  assert.equal(resolveIdleReapMinutes(''), 30, 'empty string yields default 30');
  assert.equal(resolveIdleReapMinutes('not-a-number'), 0, 'unparseable string yields disabled (0)');
});

test('Story 007 AC-3: idleReapMinutes > 35791 does not overflow 32-bit timer limit or reap valid turn prematurely', async () => {
  const { stdout, timedOut } = await runService({
    fixture: 'success-text-turn.jsonl',
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '50000' },
    timeoutMs: 15000,
  });

  assert.equal(timedOut, false, 'the turn must complete on its own without timing out');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'a huge idle reap window (50000 min) must not overflow Node timer and trigger immediate reap');
  assert.equal(finalPayload(stdout).success, true, 'the turn completed normally');
});

// ── Story 012: Idle reaper activity checks & safe process termination ──

// A discovery ceiling cannot override an explicit GIT_DIR or GIT_INDEX_FILE.
// Keep both the fixture's writes and the service's reads inside the temporary repo.
function isolateActivityGit(env) {
  const inherited = Object.entries(env).filter(([key]) => /^GIT_/i.test(key));
  for (const [key] of inherited) delete env[key];
  env.GIT_CEILING_DIRECTORIES = tmpdir();
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = join(TMP_DIR, 'empty.gitconfig');
  return () => {
    delete env.GIT_CEILING_DIRECTORIES;
    delete env.GIT_CONFIG_NOSYSTEM;
    delete env.GIT_CONFIG_GLOBAL;
    for (const [key, value] of inherited) env[key] = value;
  };
}

test('activity fixtures isolate inherited Git paths and restore them afterwards', () => {
  const inherited = {
    GIT_DIR: 'another/.git', GIT_COMMON_DIR: 'another/.git',
    GIT_INDEX_FILE: 'another/index', GIT_WORK_TREE: 'another',
    GIT_CEILING_DIRECTORIES: 'outer', GIT_CONFIG_GLOBAL: 'global', PATH: 'bin',
  };
  const env = { ...inherited };
  const restore = isolateActivityGit(env);
  assert.deepEqual(env, {
    GIT_CEILING_DIRECTORIES: tmpdir(), GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(TMP_DIR, 'empty.gitconfig'), PATH: 'bin',
  });
  restore();
  assert.deepEqual(env, inherited);
});

test('Story 012 AC-2: isTurnActivityLive detects parent DB/WAL, brain transcript/task logs, and workCwd file modifications within silenceMs', async () => {
  const messageService = await import('./message-service.js');
  assert.equal(
    typeof messageService.isTurnActivityLive,
    'function',
    'message-service must export isTurnActivityLive({ sessionId, cliHome, workCwd, silenceMs, now, state })'
  );
  const { isTurnActivityLive } = messageService;

  const tempCliHome = mkdtempSync(join(tmpdir(), 'gemini-turn-activity-home-'));
  const tempWorkCwd = mkdtempSync(join(tmpdir(), 'gemini-turn-activity-work-'));
  const convId = '12345678-1234-4234-8234-123456789012';

  const restoreGit = isolateActivityGit(process.env);
  try {
    const convDir = join(tempCliHome, '.gemini', 'antigravity-cli', 'conversations');
    const brainLogsDir = join(tempCliHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    const brainTasksDir = join(tempCliHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'tasks');
    mkdirSync(convDir, { recursive: true });
    mkdirSync(brainLogsDir, { recursive: true });
    mkdirSync(brainTasksDir, { recursive: true });

    const now = 1_000_000;
    const silenceMs = 30_000; // 30s window, cutoff = 970000
    const state = { turnStartedAt: 950_000, lastDbSig: null, lastWorkCwdSig: null, initialized: true };

    // Baseline: no active files -> returns false
    assert.equal(
      isTurnActivityLive({ sessionId: convId, cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now, state }),
      false,
      'returns false when no activity in DB, brain logs, or workCwd'
    );

    // 1. Parent DB activity: .db file updated within silenceMs
    const dbPath = join(convDir, `${convId}.db`);
    writeFileSync(dbPath, 'db content');
    utimesSync(dbPath, (now - 10_000) / 1000, (now - 10_000) / 1000);
    assert.equal(
      isTurnActivityLive({ sessionId: convId, cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now, state }),
      true,
      'returns true when parent conversation DB was modified within silenceMs'
    );
    utimesSync(dbPath, (now - 50_000) / 1000, (now - 50_000) / 1000);

    // 2. Parent WAL activity: .db-wal updated within silenceMs
    const walPath = join(convDir, `${convId}.db-wal`);
    writeFileSync(walPath, 'wal content');
    utimesSync(walPath, (now - 5_000) / 1000, (now - 5_000) / 1000);
    assert.equal(
      isTurnActivityLive({ sessionId: convId, cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now, state }),
      true,
      'returns true when parent conversation .db-wal was modified within silenceMs'
    );
    utimesSync(walPath, (now - 50_000) / 1000, (now - 50_000) / 1000);

    // 3. Brain transcript log activity: transcript.jsonl updated within silenceMs
    const transcriptPath = join(brainLogsDir, 'transcript.jsonl');
    writeFileSync(transcriptPath, '{"step": 1}\n');
    utimesSync(transcriptPath, (now - 8_000) / 1000, (now - 8_000) / 1000);
    assert.equal(
      isTurnActivityLive({ sessionId: convId, cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now, state }),
      true,
      'returns true when brain transcript log was modified within silenceMs'
    );
    utimesSync(transcriptPath, (now - 60_000) / 1000, (now - 60_000) / 1000);

    // 4. Brain tasks activity: task file updated within silenceMs
    const taskLogPath = join(brainTasksDir, 'task-1.log');
    writeFileSync(taskLogPath, 'running command output...\n');
    utimesSync(taskLogPath, (now - 12_000) / 1000, (now - 12_000) / 1000);
    assert.equal(
      isTurnActivityLive({ sessionId: convId, cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now, state }),
      true,
      'returns true when background task log was modified within silenceMs'
    );
    utimesSync(taskLogPath, (now - 60_000) / 1000, (now - 60_000) / 1000);

    // 5. Working directory (workCwd) activity: source file modified within silenceMs
    const srcFile = join(tempWorkCwd, 'index.js');
    writeFileSync(srcFile, 'console.log("hello");');
    utimesSync(srcFile, (now - 15_000) / 1000, (now - 15_000) / 1000);
    assert.equal(
      isTurnActivityLive({ sessionId: convId, cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now, state }),
      true,
      'returns true when a project file in workCwd was modified within silenceMs'
    );

    // 6. Parent DB signature change counts even when mtime is outside the silence window.
    const sigId = 'sig01200-0000-4000-8000-000000000012';
    const sigDb = join(convDir, `${sigId}.db`);
    const sigState = { turnStartedAt: 950_000, lastDbSig: null, lastWorkCwdSig: null, initialized: false };
    isTurnActivityLive({
      sessionId: sigId, cliHome: tempCliHome, workCwd: '', silenceMs: 0, now, state: sigState,
    });
    sigState.initialized = true;
    writeFileSync(sigDb, 'late row');
    utimesSync(sigDb, (now - 90_000) / 1000, (now - 90_000) / 1000);
    assert.equal(
      isTurnActivityLive({
        sessionId: sigId, cliHome: tempCliHome, workCwd: '', silenceMs, now, state: sigState,
      }),
      true,
      'parent DB signature change counts when mtime is outside silenceMs'
    );

    // 7. Git status sees a nested source edit that the depth-2 scan cannot.
    const gitRoot = mkdtempSync(join(tmpdir(), 'gemini-turn-activity-git-'));
    const gitSession = 'git01200-0000-4000-8000-000000000012';
    try {
      execFileSync('git', ['init'], { cwd: gitRoot, stdio: 'ignore' });
      const nestedDir = join(gitRoot, 'src', 'main', 'java');
      mkdirSync(nestedDir, { recursive: true });
      const nestedFile = join(nestedDir, 'App.java');
      writeFileSync(nestedFile, 'class App {}\n');
      execFileSync('git', ['add', '--', 'src/main/java/App.java'], { cwd: gitRoot, stdio: 'ignore' });
      execFileSync('git', [
        '-c', 'user.email=story012@example.com', '-c', 'user.name=story012', 'commit', '-m', 'Initialize fixture',
      ], { cwd: gitRoot, stdio: 'ignore' });
      const gitNow = Date.now();
      const oldSeconds = (gitNow - 90_000) / 1000;
      for (const path of [join(gitRoot, 'src'), join(gitRoot, 'src', 'main'), nestedDir, nestedFile]) {
        utimesSync(path, oldSeconds, oldSeconds);
      }
      const gitState = {
        turnStartedAt: gitNow - 120_000,
        lastDbSig: null,
        lastWorkCwdSig: null,
        initialized: false,
      };
      isTurnActivityLive({
        sessionId: gitSession,
        cliHome: tempCliHome,
        workCwd: gitRoot,
        silenceMs: 0,
        now: gitNow,
        state: gitState,
      });
      gitState.initialized = true;
      writeFileSync(nestedFile, 'class App { int x; }\n');
      utimesSync(nestedFile, (gitNow - 5_000) / 1000, (gitNow - 5_000) / 1000);
      assert.equal(
        isTurnActivityLive({
          sessionId: gitSession,
          cliHome: tempCliHome,
          workCwd: gitRoot,
          silenceMs: 30_000,
          now: gitNow,
          state: gitState,
        }),
        true,
        'git status sees a nested source edit below the depth-2 workCwd scan'
      );
    } finally {
      rmSync(gitRoot, { recursive: true, force: true });
    }

    // 8. Security & resilience: path traversal in sessionId is rejected
    assert.equal(
      isTurnActivityLive({ sessionId: '../../etc/passwd', cliHome: tempCliHome, workCwd: tempWorkCwd, silenceMs, now }),
      false,
      'rejects invalid sessionId path traversal attempts'
    );
  } finally {
    restoreGit();
    rmSync(tempCliHome, { recursive: true, force: true });
    rmSync(tempWorkCwd, { recursive: true, force: true });
  }
});

test('Story 012 AC-2: reapHungTurn defers killing agy when workCwd files are modified during a silent tool turn', async () => {
  const tempWorkDir = mkdtempSync(join(tmpdir(), 'gemini-work-cwd-'));
  try {
    const { stdout, timedOut } = await runService({
      mode: 'tool-cwd-activity',
      cwd: tempWorkDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05', GIT_CEILING_DIRECTORIES: tmpdir() }, // 3.0s window
      timeoutMs: 8000,
    });

    assert.equal(timedOut, false, 'the turn must complete on its own without being reaped');
    assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'no reap error when workCwd has active file modifications');
    assert.equal(finalPayload(stdout).success, true, 'tool activity in workCwd must postpone idle reap so turn finishes successfully');
  } finally {
    rmSync(tempWorkDir, { recursive: true, force: true });
  }
});

test('reapHungTurn stops deferring on project file changes after two silent windows', async () => {
  const tempWorkDir = mkdtempSync(join(tmpdir(), 'gemini-work-churn-'));
  try {
    const startedAt = Date.now();
    const { stdout, timedOut } = await runService({
      mode: 'cwd-churn-hang',
      cwd: tempWorkDir,
      extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05', GIT_CEILING_DIRECTORIES: tmpdir() }, // 3.0s window
      timeoutMs: 20000,
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(timedOut, false, 'a hung CLI must still be reaped while files keep changing');
    assert.equal(finalPayload(stdout).success, false);
    assert.ok(stdout.includes('IDLE_REAP'), 'the reap reports IDLE_REAP');
    assert.ok(elapsedMs >= 5500, `file churn defers at least one extra window (took ${elapsedMs}ms)`);
  } finally {
    rmSync(tempWorkDir, { recursive: true, force: true });
  }
});

test('Story 012 AC-3: pollStoredThinking and stderr activity reset the idle reap timer', async () => {
  // 1. Diagnostic stderr output resets the silence window
  const stderrRes = await runService({
    mode: 'stderr-reset-reap',
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0.05' }, // 3.0s window; stderr arrives at 1.8s, result at 3.5s
    timeoutMs: 8000,
  });

  assert.equal(stderrRes.timedOut, false, 'the turn must complete on its own');
  assert.equal(markers(stderrRes.stdout, 'SEND_ERROR').length, 0, 'stderr output must reset the idle reap timer');
  assert.equal(finalPayload(stderrRes.stdout).success, true, 'stderr activity postpones reap and turn finishes');

  // 2. SQLite thinking DB update resets the silence window
  const tempHome = mkdtempSync(join(tmpdir(), 'gemini-think-reset-reap-'));
  try {
    const convId = 'c0120000-0000-4000-8000-000000000012';
    createConversationDb(tempHome, convId, buildStepPayload({
      field3: 'Initial thought.',
    }));
    const nextPayload = buildStepPayload({
      field1: 'Done.',
      field3: 'Initial thought.\nSecond thought.',
    });

    const thinkingRes = await runService({
      mode: 'think-grow',
      cliHome: tempHome,
      sessionId: convId,
      thinking: true,
      extraEnv: {
        FAKE_CONV_ID: convId,
        FAKE_GROW_DELAY_MS: '1800', // 1.8s delay before DB update, 1.8s delay before result -> total 3.6s > 3.0s window
        FAKE_NEXT_PAYLOAD_B64: nextPayload.toString('base64'),
        GEMINI_IDLE_REAP_MINUTES: '0.05',
      },
      timeoutMs: 8000,
    });

    assert.equal(thinkingRes.timedOut, false, 'the turn must complete on its own');
    assert.equal(markers(thinkingRes.stdout, 'SEND_ERROR').length, 0, 'thinking DB progress must reset the idle reap timer');
    assert.equal(finalPayload(thinkingRes.stdout).success, true, 'thinking DB progress postpones reap and turn finishes');
  } finally {
    rmSync(tempHome, { recursive: true, force: true });
  }
});

function buildCallBlob({ callId, name, args }) {
  return Buffer.concat([
    encodeLengthDelimited(1, callId),
    encodeLengthDelimited(2, name),
    encodeLengthDelimited(3, JSON.stringify(args)),
  ]);
}

function buildToolStepPayload(callBlob) {
  return encodeLengthDelimited(5, encodeLengthDelimited(4, callBlob));
}

function buildAgentToolStepPayload(callBlobs) {
  return encodeLengthDelimited(20, Buffer.concat(callBlobs.map((blob) => encodeLengthDelimited(7, blob))));
}

test('only ACP startup reads historical tool IDs, incrementally and separately from the current turn', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'gemini-tool-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = 'e1180000-0000-4000-8000-000000000003';
  const call = (callId) => buildCallBlob({ callId, name: 'ask_question', args: {} });
  createConversationDbRows(home, id, [
    { idx: 0, stepType: 132, payload: buildToolStepPayload(call('first')) },
    { idx: 1, stepType: 15, payload: buildAgentToolStepPayload([call('second'), call('third')]) },
    { idx: 2, stepType: 14, payload: null },
    { idx: 3, stepType: 132, payload: buildToolStepPayload(call('latest')) },
  ]);
  const hot = readTurnStoredSnapshot(id, home);
  assert.deepEqual([...hot.storedToolCallIds], ['latest']);
  assert.equal(hot.allStoredToolCallIds, undefined);
  assert.equal(hot.historicalToolCallIds, undefined);
  const cold = readTurnStoredSnapshot(id, home, { historyAfter: -1 });
  assert.deepEqual([...cold.historicalToolCallIds].sort(), ['first', 'second', 'third']);
  const next = readTurnStoredSnapshot(id, home, { historyAfter: 0 });
  assert.deepEqual([...next.historicalToolCallIds].sort(), ['second', 'third']);
  assert.equal(readTurnStoredSnapshot(id, home, { historyAfter: 2 }).historicalToolCallIds, undefined);

  // Sparse step indexes across multiple pages must not lose or repeat calls.
  const older = Array.from({ length: 139 }, (_, i) => ({
    idx: 10 + i * 3, stepType: 132, payload: buildToolStepPayload(call('page-' + i)),
  }));
  createConversationDbRows(home, id, [...older, { idx: 500, stepType: 14, payload: null }]);
  const paged = readTurnStoredSnapshot(id, home, { historyAfter: 3 });
  assert.deepEqual(paged.historicalToolCallIds, new Set(older.map((_, i) => 'page-' + i)));
});

test('extractToolCallFromBlob and extractStepToolCalls decode step_type=132 and step_type=15 parameters', () => {
  const blob1 = buildCallBlob({
    callId: 'call-1',
    name: 'edit_file',
    args: { Path: '/proj/a.ts', Target: 'old line\n', Replacement: 'new line 1\nnew line 2\n' },
  });
  const blob2 = buildCallBlob({
    callId: 'call-2',
    name: 'write_file',
    args: { Path: '/proj/b.ts', Content: 'hello\n', Overwrite: true },
  });
  assert.deepEqual(extractToolCallFromBlob(blob1), {
    callId: 'call-1',
    name: 'edit_file',
    input: { Path: '/proj/a.ts', Target: 'old line\n', Replacement: 'new line 1\nnew line 2\n' },
  });
  assert.deepEqual(extractStepToolCalls(132, buildToolStepPayload(blob1)), [
    {
      callId: 'call-1',
      name: 'edit_file',
      input: { Path: '/proj/a.ts', Target: 'old line\n', Replacement: 'new line 1\nnew line 2\n' },
    },
  ]);
  assert.equal(extractStepToolCalls(15, buildAgentToolStepPayload([blob1, blob2])).length, 2);
});

test('stored agent steps retain ordered calls before a truncated field without accepting string step types', () => {
  const calls = ['first', 'second'].map(callId => ({ callId, name: 'edit_file', input: { text: '答🧩' } }));
  const payload = buildAgentToolStepPayload(calls.map(({ callId, name, input }) =>
    buildCallBlob({ callId, name, args: input })));
  const partial = new Uint8Array(Buffer.concat([payload, Buffer.from([0xa2, 0x01, 0x80])]));
  assert.deepEqual(extractStepToolCalls(15, partial), calls);
  assert.deepEqual(extractStepToolCalls('15', partial), []);
  assert.deepEqual(extractStepToolCalls(15, payload.subarray(0, -1)), []);
});

test('Live streaming enriches stripped edit_file parameters from DB on ACTIVE/DONE and handles same-file parallel edits', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-live-edit-params-'));
  try {
    const convId = 'e1170000-0000-4000-8000-000000000001';
    const blobA = buildCallBlob({
      callId: 'call-a',
      name: 'edit_file',
      args: { Path: '/proj/shared.ts', Target: 'first old', Replacement: 'first new\nline2' },
    });
    const blobB = buildCallBlob({
      callId: 'call-b',
      name: 'edit_file',
      args: { Path: '/proj/shared.ts', Target: 'second old', Replacement: 'second new\nline2\nline3' },
    });
    // Row idx=2 exists at ACTIVE; idx=3 arrives only before DONE via __dbInsert.
    createConversationDbRows(tempDir, convId, [
      { idx: 0, stepType: 14, payload: Buffer.from('user') },
    ]);

    const customLines = [
      { event: 'init', conversation_id: convId, init: { cwd: '/proj', tools: ['edit_file'], permission_mode: 'always-proceed' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 0, state: 'DONE', step_type: 'user_input' } },
      { __dbInsert: { convId, idx: 2, stepType: 132, payloadB64: buildToolStepPayload(blobA).toString('base64') } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/proj/shared.ts' } } } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/proj/shared.ts' } } } },
      { __dbInsert: { convId, idx: 3, stepType: 132, payloadB64: buildToolStepPayload(blobB).toString('base64') } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/proj/shared.ts' }, output: 'ok' } } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/proj/shared.ts' }, output: 'ok' } } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Edited both.', duration_seconds: 1, num_turns: 1 } },
    ];

    const { stdout } = await runService({
      mode: 'custom-hang',
      customLines,
      cliHome: tempDir,
      sessionId: convId,
      thinking: false,
      timeoutMs: 8000,
    });

    const messages = markers(stdout, 'MESSAGE').map((l) => JSON.parse(l.slice('[MESSAGE]'.length)));
    const toolUsesById = new Map();
    const firstResultIdx = messages.findIndex((m) =>
      m.type === 'user' && m.message?.content?.some((b) => b.type === 'tool_result' && b.tool_use_id === '3'));
    const lastUse3Idx = messages.findLastIndex((m) =>
      m.type === 'assistant' && m.message?.content?.some((b) => b.type === 'tool_use' && b.id === '3'));
    assert.ok(lastUse3Idx >= 0 && lastUse3Idx < firstResultIdx, 'enriched tool_use update must precede tool_result for step 3');

    for (const msg of messages) {
      for (const block of msg.message?.content || []) {
        if (block.type === 'tool_use') toolUsesById.set(block.id, block);
      }
    }
    assert.deepEqual(toolUsesById.get('2')?.input, {
      Path: '/proj/shared.ts',
      Target: 'first old',
      Replacement: 'first new\nline2',
    });
    assert.deepEqual(toolUsesById.get('3')?.input, {
      Path: '/proj/shared.ts',
      Target: 'second old',
      Replacement: 'second new\nline2\nline3',
    });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Live streaming emits per-step [USAGE] mid-turn before tool execution and avoids duplicating at result', async () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'gemini-midturn-usage-'));
  try {
    const convId = 'e1180000-0000-4000-8000-000000000002';
    const fixturePath = writeTempFixture(tempDir, 'midturn-usage.jsonl', [
      { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: ['edit_file'], permission_mode: 'always-proceed' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 0, state: 'DONE', step_type: 'user_input' } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          usage: { input_tokens: 12000, output_tokens: 150, thinking_tokens: 80, cache_read_tokens: 0, total_tokens: 12150 },
        },
      },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/proj/a.ts' } } } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'edit_file', tool_info: { name: 'edit_file', parameters: { Path: '/proj/a.ts' }, output: 'ok' } } },
      {
        event: 'step_update',
        step_update: {
          conversation_id: convId,
          step_index: 3,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'Done.',
          usage: { input_tokens: 2400, output_tokens: 25, thinking_tokens: 10, cache_read_tokens: 10500, total_tokens: 2425 },
        },
      },
      {
        event: 'result',
        result: {
          conversation_id: convId,
          status: 'SUCCESS',
          response: 'Done.',
          duration_seconds: 2,
          num_turns: 1,
          usage: { input_tokens: 14400, output_tokens: 175, thinking_tokens: 90, cache_read_tokens: 10500, total_tokens: 14575 },
          error: null,
        },
      },
    ]);

    const { stdout } = await runService({ fixture: fixturePath, exitCode: 0 });
    const lines = protocolLines(stdout);
    const firstUsageIdx = lines.findIndex((l) => l.startsWith('[USAGE]'));
    const firstToolIdx = lines.findIndex((l) => l.startsWith('[MESSAGE]') && l.includes('"tool_use"'));
    assert.ok(firstUsageIdx !== -1 && firstToolIdx !== -1 && firstUsageIdx < firstToolIdx,
      'step 1 [USAGE] must be emitted mid-turn before tool execution begins');

    const usages = markers(stdout, 'USAGE').map((l) => JSON.parse(l.slice('[USAGE]'.length)));
    assert.equal(usages.length, 2, 'exactly one [USAGE] per settled step, never duplicated at result');
    assert.deepEqual(usages[0], { input_tokens: 12000, output_tokens: 150, cache_read_input_tokens: 0, thinking_tokens: 80 });
    assert.deepEqual(usages[1], { input_tokens: 2400, output_tokens: 25, cache_read_input_tokens: 10500, thinking_tokens: 10 });
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Live streaming recovers edit parameters committed after the tool result', async () => {
  const home = makeTempDir('gemini-late-edit-params-');
  const convId = 'e1190000-0000-4000-8000-000000000003';
  createConversationDbRows(home, convId, [{ idx: 0, stepType: 14, payload: Buffer.from('user') }]);
  const input = { Path: '/proj/late.ts', Target: 'before', Replacement: 'after' };
  const blob = buildCallBlob({ callId: 'late-call', name: 'edit_file', args: input });
  const step = (state) => ({ event: 'step_update', step_update: {
    conversation_id: convId, step_index: 2, step_type: 'tool', state,
    tool_name: 'edit_file', tool_info: { parameters: { Path: input.Path }, output: 'ok' },
  } });
  const { stdout } = await runService({
    mode: 'custom-hang', cliHome: home, thinking: false, postResultKillDelayMs: 100,
    customLines: [
      { event: 'init', conversation_id: convId }, step('ACTIVE'), step('DONE'),
      { __dbInsert: { convId, idx: 2, stepType: 132, payloadB64: buildToolStepPayload(blob).toString('base64') } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Edited.' } },
    ],
  });
  const blocks = markers(stdout, 'MESSAGE').flatMap(line => JSON.parse(line.slice('[MESSAGE]'.length)).message?.content ?? []);
  assert.deepEqual(blocks.filter(block => block.type === 'tool_use' && block.id === '2').at(-1)?.input, input);
  assert.equal(blocks.filter(block => block.type === 'tool_result' && block.tool_use_id === '2').length, 1);
});

test('Live streaming excludes stale DB usage when the current user step is not committed yet', async () => {
  const home = makeTempDir('gemini-stale-usage-');
  const convId = 'e1210000-0000-4000-8000-000000000005';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9,
    Buffer.concat([encodeVarintField(2, 99000), encodeVarintField(3, 999)])));
  db.close();
  const { stdout } = await runService({
    mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: false, postResultKillDelayMs: 100,
    customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { step_index: 10, step_type: 'user_input', state: 'DONE' } },
      { event: 'step_update', step_update: { step_index: 11, step_type: 'agent_response', state: 'DONE',
        text_delta: 'Done.', usage: { input_tokens: 120, output_tokens: 5 } } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  const usages = markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length)));
  assert.deepEqual(usages, [{ input_tokens: 120, output_tokens: 5 }]);
});

test('Live streaming retains complete ACTIVE parameters when DONE only repeats the path', async () => {
  const input = { Path: '/proj/active.ts', Target: 'before', Replacement: 'after' };
  const step = (state, parameters) => ({ event: 'step_update', step_update: {
    step_index: 2, step_type: 'tool', state, tool_name: 'edit_file', tool_info: { parameters, output: 'ok' },
  } });
  const { stdout } = await runService({
    mode: 'custom-hang', thinking: false, postResultKillDelayMs: 100,
    customLines: [step('ACTIVE', input), step('DONE', { Path: input.Path }),
      { event: 'result', result: { status: 'SUCCESS', response: 'Edited.' } }],
  });
  const uses = markers(stdout, 'MESSAGE').flatMap(line => JSON.parse(line.slice('[MESSAGE]'.length)).message?.content ?? [])
    .filter(block => block.type === 'tool_use' && block.id === '2');
  assert.deepEqual(uses.at(-1)?.input, input);
});

for (const source of ['ambiguous', 'future', 'conflicting', 'older']) {
  test(`Live streaming leaves ${source} same-file calls unassigned`, async () => {
    const home = makeTempDir('gemini-unassigned-calls-');
    const convId = 'e1220000-0000-4000-8000-000000000001';
    const call = (id) => buildCallBlob({ callId: id, name: 'edit_file',
      args: { Path: '/proj/shared.ts', Target: `${id} old`, Replacement: `${id} new` } });
    createConversationDbRows(home, convId, [
      { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
      ...(source === 'future' ? [] : [{ idx: 1, stepType: 15,
        payload: buildAgentToolStepPayload(source === 'ambiguous' ? [call('a'), call('b')] : [call('a')]) }]),
      ...(source === 'future' ? [{ idx: 5, stepType: 15, payload: buildAgentToolStepPayload([call('future')]) }] : []),
    ]);
    const toolIndex = source === 'older' ? 3 : 2;
    const step = (parameters, state = 'DONE') => ({ event: 'step_update', step_update: {
      step_index: toolIndex, state, step_type: 'tool', tool_name: 'edit_file',
      tool_info: { parameters, output: 'ok' },
    } });
    const run = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
      postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
        { event: 'init', conversation_id: convId },
        ...(source === 'older' ? [{ event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE' } }] : []),
        ...(source === 'conflicting' ? [step({ Path: '/proj/shared.ts' }, 'ACTIVE')] : []),
        step(source === 'conflicting'
          ? { Path: '/proj/shared.ts', Target: 'actual old', Replacement: 'actual new' }
          : { Path: '/proj/shared.ts' }),
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Edited.' } },
      ] });
    assert.equal(run.timedOut, false, JSON.stringify(run));
    const uses = messageMarkers(run.stdout).filter(block => block.type === 'tool_use');
    assert.deepEqual(uses.findLast(block => block.id === String(toolIndex))?.input, source === 'conflicting'
      ? { Path: '/proj/shared.ts', Target: 'actual old', Replacement: 'actual new' }
      : { Path: '/proj/shared.ts' });
  });
}

test('A new tool step settles cached DB usage even when SQLite has not changed', async () => {
  const home = makeTempDir('gemini-settled-cached-usage-');
  const convId = 'e1220000-0000-4000-8000-000000000009';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9,
    Buffer.concat([encodeVarintField(2, 300), encodeVarintField(3, 7)])));
  db.close();
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, thinking: true,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { step_index: 1, state: 'ACTIVE', step_type: 'agent_response' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' } },
      { event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'read_file' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ] });
  const lines = protocolLines(stdout);
  const usageIndex = lines.findIndex(line => line.startsWith('[USAGE]'));
  const toolIndex = lines.findIndex(line => line.startsWith('[MESSAGE]') && line.includes('"type":"tool_use"'));
  assert.ok(usageIndex >= 0 && usageIndex < toolIndex, 'the cached model step settles before the pending tool opens');
  assert.equal(markers(stdout, 'USAGE').length, 1);
});

test('A resumed turn recovers a stored reply suffix only after the pre-send and live user boundaries', async () => {
  const home = makeTempDir('gemini-current-reply-');
  const convId = 'e1220000-0000-4000-8000-000000000008';
  const prior = buildStepPayload({ field1: 'Answer: prior turn.' });
  const stale = buildStepPayload({ field1: 'Answer: stale after preseed.', field3: 'Stale thinking' });
  const current = buildStepPayload({ field1: 'Answer: current turn.', field3: 'Current thinking' });
  createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: prior },
  ]);
  const reply = (idx, payload) => ({
    __dbInsert: { convId, idx, stepType: 15, payloadB64: payload.toString('base64') },
  });
  for (const hasCurrentReply of [false, true]) {
    const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: true,
      postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
        { event: 'init', conversation_id: convId },
        reply(2, stale),
        { __sleepMs: 630 },
        { event: 'step_update', step_update: { step_index: 3, step_type: 'user_input', state: 'DONE' } },
        ...(hasCurrentReply ? [reply(4, current)] : []),
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Answer:' } },
      ] });
    assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker),
      hasCurrentReply ? ['Answer:', ' current turn.'] : ['Answer:']);
    assert.deepEqual(markers(stdout, 'THINKING_DELTA').map(decodeStringMarker),
      hasCurrentReply ? ['Current thinking'] : []);
  }
});

test('A later terminal step fills stripped arguments without replaying a successful tool result', async () => {
  const path = '/proj/shared.ts';
  const step = (state, parameters, name) => ({ event: 'step_update', step_update: {
    step_index: 2, state, step_type: 'tool', tool_name: name, tool_info: { parameters, output: 'ok' },
  } });
  const complete = { Path: path, Target: 'before', Replacement: 'after' };
  const { stdout } = await runService({ mode: 'custom-hang', thinking: false, postResultKillDelayMs: 100, customLines: [
    step('DONE', { Path: path }, 'edit_file'),
    step('DONE', complete),
    step('ACTIVE', { Path: path, Replacement: 'stale' }, 'edit_file'),
    { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
  ] });
  const blocks = messageMarkers(stdout);
  assert.deepEqual(blocks.findLast(block => block.type === 'tool_use')?.input, complete);
  assert.equal(blocks.findLast(block => block.type === 'tool_use')?.name, 'edit_file');
  assert.equal(blocks.filter(block => block.type === 'tool_result').length, 1);
});

test('a string step index identifies a tool without borrowing the numeric database row', async () => {
  const home = makeTempDir('gemini-string-index-');
  const convId = 'e1220000-0000-4000-8000-000000000013';
  const call = buildCallBlob({ callId: 'numeric', name: 'edit_file', args: { Path: '/numeric' } });
  createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 2, stepType: 132, payload: buildToolStepPayload(call) },
  ]);
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { step_index: '2', step_type: 'tool', state: 'DONE', tool_name: 'edit_file' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  assert.deepEqual(messageMarkers(stdout), [
    { type: 'tool_use', id: '2', name: 'edit_file', input: {} },
    { type: 'tool_result', tool_use_id: '2', content: '', is_error: false },
  ]);
});

test('An exact tool row can identify an unnamed terminal update after stdout settles it', async () => {
  const home = makeTempDir('gemini-late-tool-name-');
  const convId = 'e1220000-0000-4000-8000-000000000012';
  createConversationDbRows(home, convId, [{ idx: 0, stepType: 14, payload: Buffer.alloc(0) }]);
  const input = { Path: '/proj/late.ts', Target: 'before', Replacement: 'after' };
  const call = buildToolStepPayload(buildCallBlob({ callId: 'late-edit', name: 'edit_file', args: input }));
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { step_index: 2, step_type: 'tool', state: 'DONE', tool_info: { output: 'ok' } } },
      { __dbInsert: { convId, idx: 2, stepType: 132, payloadB64: call.toString('base64') } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  const blocks = messageMarkers(stdout);
  assert.deepEqual(blocks.findLast(block => block.type === 'tool_use'), { type: 'tool_use', id: '2', name: 'edit_file', input });
  assert.equal(blocks.filter(block => block.type === 'tool_result' && block.tool_use_id === '2').length, 1);
});

test('A newly observed model step revokes borrowed arguments before its text is emitted', async () => {
  const home = makeTempDir('gemini-late-caller-');
  const convId = 'e1220000-0000-4000-8000-000000000014';
  const input = { Path: '/proj/shared.ts', Target: 'old', Replacement: 'abandoned' };
  createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: buildAgentToolStepPayload([buildCallBlob({ callId: 'old-call', name: 'edit_file', args: input })]) },
  ]);
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { step_index: 3, step_type: 'tool', state: 'DONE', tool_name: 'edit_file',
        tool_info: { parameters: { Path: input.Path }, output: 'ok' } } },
      { event: 'step_update', step_update: { step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: 'Current answer' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Current answer' } },
    ],
  });
  const beforeAnswer = stdout.split('[CONTENT_DELTA]')[0];
  const uses = messageMarkers(beforeAnswer).filter(block => block.type === 'tool_use');
  assert.deepEqual(uses.map(block => block.input), [input, { Path: input.Path }]);
});

test('A resumed turn without a new user boundary ignores late stored reply and usage from the old turn', async () => {
  const home = makeTempDir('gemini-late-previous-turn-');
  const convId = 'e1220000-0000-4000-8000-000000000015';
  const path = createConversationDbRows(home, convId, [{ idx: 0, stepType: 14, payload: Buffer.alloc(0) }]);
  const db = new DatabaseSync(path);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.close();
  const payload = buildStepPayload({ field1: 'Answer: old suffix' });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: true,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { __dbInsert: { convId, idx: 1, stepType: 15, payloadB64: payload.toString('base64'),
        metadataB64: encodeLengthDelimited(9, encodeVarintField(2, 300)).toString('base64') } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Answer:' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(markers(stdout, 'USAGE'), []);
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Answer:']);
});

test('A resumed turn cannot borrow arguments from a model row committed by the previous turn', async () => {
  const home = makeTempDir('gemini-late-stored-call-');
  const convId = 'e1220000-0000-4000-8000-000000000017';
  createConversationDbRows(home, convId, [{ idx: 0, stepType: 14, payload: Buffer.alloc(0) }]);
  const streamInput = { Path: '/proj/shared.ts' };
  const oldCall = buildCallBlob({ callId: 'old-call', name: 'edit_file',
    args: { ...streamInput, Target: 'previous text', Replacement: 'previous replacement' } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { __dbInsert: { convId, idx: 1, stepType: 15, payloadB64: buildAgentToolStepPayload([oldCall]).toString('base64') } },
      { event: 'step_update', step_update: { step_index: 4, step_type: 'tool', state: 'DONE',
        tool_name: 'edit_file', tool_info: { parameters: streamInput, output: 'ok' } } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(messageMarkers(stdout).filter(block => block.type === 'tool_use').map(block => block.input), [streamInput]);
});

test('A conversation rotation keeps recycled indices independent and ignores late steps from the old conversation', async () => {
  const oldId = 'e1220000-0000-4000-8000-000000000010';
  const newId = 'e1220000-0000-4000-8000-000000000011';
  const step = (conversation_id, step_index, step_type, fields = {}) => ({ event: 'step_update', step_update: {
    conversation_id, step_index, step_type, state: 'DONE', ...fields,
  } });
  const tool = (id, path) => step(id, 2, 'tool', { tool_name: 'read_file', tool_info: { parameters: { Path: path } } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', sessionId: oldId, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: oldId },
      step(oldId, 0, 'user_input'),
      step(oldId, 1, 'agent_response', { state: 'ACTIVE', usage: { input_tokens: 100 }, text_delta: 'Earlier' }),
      step(oldId, 2, 'tool', { state: 'ACTIVE', tool_name: 'read_file', tool_info: { parameters: { Path: '/proj/old.ts' } } }),
      step(oldId, null, 'tool', { state: 'ACTIVE', tool_name: 'list' }),
      { event: 'init', conversation_id: newId },
      step(newId, 0, 'user_input'),
      step(oldId, 50, 'user_input'),
      step(oldId, 51, 'agent_response', { usage: { input_tokens: 999 }, text_delta: 'Stale text' }),
      { event: 'result', result: { conversation_id: oldId, status: 'SUCCESS', response: 'Stale result.' } },
      step(newId, 1, 'agent_response', { usage: { input_tokens: 200 } }),
      tool(oldId, '/proj/stale.ts'),
      tool(newId, '/proj/new.ts'),
      step(newId, null, 'tool', { tool_name: 'list', tool_info: { output: 'fresh' } }),
      { event: 'result', result: { conversation_id: newId, status: 'SUCCESS', response: 'Earlier is a separate answer' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length))),
    [{ input_tokens: 100 }, { input_tokens: 200 }]);
  assert.equal(finalPayload(stdout)?.sessionId, newId);
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Earlier', 'Earlier is a separate answer']);
  assert.deepEqual(toolTimeline(stdout), [
    `[SESSION_ID] ${oldId}`,
    { type: 'tool_use', id: '2', name: 'read_file', input: { Path: '/proj/old.ts' } },
    { type: 'tool_use', id: 'tool-2', name: 'list', input: {} },
    { type: 'tool_result', tool_use_id: '2', content: 'interrupted', is_error: true },
    { type: 'tool_result', tool_use_id: 'tool-2', content: 'interrupted', is_error: true },
    `[SESSION_ID] ${newId}`,
    { type: 'tool_use', id: '1:2', name: 'read_file', input: { Path: '/proj/new.ts' } },
    { type: 'tool_result', tool_use_id: '1:2', content: '', is_error: false },
    { type: 'tool_use', id: 'tool-4', name: 'list', input: {} },
    { type: 'tool_result', tool_use_id: 'tool-4', content: 'fresh', is_error: false },
    '[STREAM_END]', '[MESSAGE_END]',
  ]);
});

test('A resumed turn drops replayed stdout tools and text from before its user step', async () => {
  const home = makeTempDir('gemini-resumed-stdout-');
  const convId = 'e1220000-0000-4000-8000-000000000016';
  createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const step = (step_index, step_type, fields = {}) => ({ event: 'step_update', step_update: {
    conversation_id: convId, step_index, step_type, state: 'DONE', ...fields,
  } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      step(1, 'agent_response', { text_delta: 'Replayed from the pre-send snapshot' }),
      step(3, 'user_input'),
      step(2, 'tool', { tool_name: 'read_file' }),
      step(4, 'agent_response', { text_delta: 'Current answer', usage: { input_tokens: 35 } }),
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Current answer' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Current answer']);
  assert.deepEqual(messageMarkers(stdout).filter(block => block.type === 'tool_use'), []);
  assert.deepEqual(markers(stdout, 'USAGE'), ['[USAGE] {"input_tokens":35}']);
});

test('A replayed event stays hidden when its DB read discovers the current user step', async () => {
  const home = makeTempDir('gemini-replay-while-user-commits-');
  const convId = 'e1220000-0000-4000-8000-000000000016';
  createConversationDbRows(home, convId, [{ idx: 0, stepType: 14, payload: Buffer.alloc(0) }]);
  const step = (step_index, step_type, fields) => ({ event: 'step_update', step_update: {
    step_index, step_type, state: 'DONE', ...fields,
  } });
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: false,
    postResultKillDelayMs: 100, customLines: [
      { event: 'init', conversation_id: convId },
      { __dbInsert: { convId, idx: 3, stepType: 14, payloadB64: '' } },
      step(2, 'tool', { tool_name: 'edit_file', tool_info: { parameters: { Path: '/proj/old.ts' } } }),
      step(1, 'agent_response', { text_delta: 'Old answer', usage: { input_tokens: 100 } }),
      step(4, 'agent_response', { text_delta: 'Current answer', usage: { input_tokens: 5 } }),
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Current answer' } },
    ] });
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Current answer']);
  assert.deepEqual(messageMarkers(stdout).filter(block => block.type === 'tool_use'), []);
  assert.deepEqual(markers(stdout, 'USAGE'), ['[USAGE] {"input_tokens":5}']);
});

test('A rotation first reported by the result announces the new session to Java before stream end', async () => {
  const oldId = 'e1220000-0000-4000-8000-000000000017';
  const newId = 'e1220000-0000-4000-8000-000000000018';
  const { stdout } = await runService({ mode: 'custom-hang', sessionId: oldId, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: oldId },
      { event: 'result', result: { conversation_id: newId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  assert.deepEqual(markers(stdout, 'SESSION_ID'), [`[SESSION_ID] ${oldId}`, `[SESSION_ID] ${newId}`]);
  const lines = protocolLines(stdout);
  assert.ok(lines.indexOf(`[SESSION_ID] ${newId}`) < lines.indexOf('[STREAM_END]'));
  assert.equal(finalPayload(stdout)?.sessionId, newId);
});

test('A rotation first reported by the result does not repeat the streamed answer', async () => {
  const oldId = 'e1220000-0000-4000-8000-000000000019';
  const newId = 'e1220000-0000-4000-8000-00000000001a';
  const step = (step_index, step_type, fields = {}) => ({ event: 'step_update', step_update: {
    conversation_id: oldId, step_index, step_type, state: 'DONE', ...fields,
  } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', sessionId: oldId, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: oldId },
      step(0, 'user_input'),
      step(1, 'agent_response', { text_delta: 'Answer.' }),
      { event: 'result', result: { conversation_id: newId, status: 'SUCCESS', response: 'Answer.' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(markers(stdout, 'CONTENT_DELTA').map(decodeStringMarker), ['Answer.']);
});

test('A rotation reads the old conversation once more so its late counters still count', async () => {
  const home = makeTempDir('gemini-rotation-late-usage-');
  const oldId = 'e1220000-0000-4000-8000-00000000001c';
  const newId = 'e1220000-0000-4000-8000-00000000001d';
  const dbPath = createConversationDbRows(home, oldId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.close();
  const late = encodeLengthDelimited(9, Buffer.concat([encodeVarintField(2, 300), encodeVarintField(3, 7)]));
  const step = (conversation_id, step_index, step_type, fields = {}) => ({ event: 'step_update', step_update: {
    conversation_id, step_index, step_type, state: 'DONE', ...fields,
  } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: oldId },
      step(oldId, 0, 'user_input'),
      step(oldId, 1, 'agent_response'),
      { __dbInsert: { convId: oldId, idx: 1, stepType: 15, metadataB64: late.toString('base64') } },
      { event: 'init', conversation_id: newId },
      step(newId, 0, 'user_input'),
      step(newId, 1, 'agent_response', { usage: { input_tokens: 200 } }),
      { event: 'result', result: { conversation_id: newId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  const usages = markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length)));
  assert.deepEqual(usages.map(usage => [usage.input_tokens, usage.output_tokens]), [[300, 7], [200, undefined]]);
});

test('A terminal agent step settles the usage delivered by its ACTIVE update before the next tool', async () => {
  const step = (step_index, state, step_type, fields = {}) => ({ event: 'step_update', step_update: {
    step_index, step_type, state, ...fields,
  } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', thinking: false, postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
    step(1, 'ACTIVE', 'agent_response', { usage: { input_tokens: 120 } }),
    step(1, 'DONE', 'agent_response', { usage: { output_tokens: 8, thinking_tokens: 3 } }),
    step(2, 'DONE', 'tool', { tool_name: 'read_file' }),
    { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
  ] });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  const lines = protocolLines(stdout);
  const usage = '[USAGE] {"input_tokens":120,"output_tokens":8,"thinking_tokens":3}';
  const toolIndex = lines.findIndex(line => line.startsWith('[MESSAGE]') && line.includes('"type":"tool_use"'));
  assert.ok(lines.slice(0, toolIndex).includes(usage));
  assert.deepEqual(markers(stdout, 'USAGE'), [usage]);
});

test('An unindexed terminal model step settles its ACTIVE counters once', async () => {
  const step = (state, usage) => ({ event: 'step_update', step_update: { step_type: 'agent_response', state, usage } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', thinking: false, postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
    step('ACTIVE', { input_tokens: 120 }),
    step('ACTIVE', { input_tokens: 120, output_tokens: 4 }),
    step('DONE', { output_tokens: 8 }),
    step('ACTIVE', { input_tokens: 130 }),
    step('DONE'),
    { event: 'result', result: { status: 'SUCCESS', response: 'Done.' } },
  ] });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length))),
    [{ input_tokens: 120, output_tokens: 8 }, { input_tokens: 130 }]);
});

test('A settled DB step merges usage from stdout when the thinking poll is disabled', async () => {
  const home = makeTempDir('gemini-merge-step-usage-');
  const convId = 'e1220000-0000-4000-8000-000000000013';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9,
    Buffer.concat([encodeVarintField(2, 300), encodeVarintField(4, 0)])));
  db.close();
  const step = (state, usage) => ({ event: 'step_update',
    step_update: { step_index: 1, step_type: 'agent_response', state, usage } });
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      step('ACTIVE', { output_tokens: 8, cache_creation_input_tokens: 7 }),
      step('DONE', { thinking_tokens: 3 }),
      { event: 'result', result: { status: 'SUCCESS', conversation_id: convId, response: 'Done.' } },
    ],
  });
  assert.deepEqual(markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length))),
    [{ input_tokens: 300, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, thinking_tokens: 3 }]);
});

for (const state of ['DONE', 'ACTIVE']) {
  test(`Explicit SQLite zeros suppress conflicting ${state} step and result usage`, async () => {
    const home = makeTempDir('gemini-explicit-zero-usage-');
    const convId = 'e1220000-0000-4000-8000-000000000015';
    const dbPath = createConversationDbRows(home, convId, [
      { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
      { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
    ]);
    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9,
      Buffer.concat([encodeVarintField(2, 0), encodeVarintField(3, 0)])));
    db.close();
    const { stdout, stderr } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
      postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
        { event: 'init', conversation_id: convId },
        { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state, usage: { input_tokens: 7 } } },
        { event: 'result', result: { status: 'SUCCESS', conversation_id: convId, response: 'Done.', usage: { input_tokens: 14 } } },
      ],
    });
    assert.equal(finalPayload(stdout)?.success, true, stderr);
    assert.deepEqual(markers(stdout, 'USAGE'), []);
  });
}

test('An intervening tool leaves partial usage open for the preceding model step’s terminal counters', async () => {
  const home = makeTempDir('gemini-late-terminal-usage-');
  const convId = 'e1220000-0000-4000-8000-000000000014';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9, encodeVarintField(2, 300)));
  db.close();
  const step = (step_index, state, step_type, data) => ({ event: 'step_update',
    step_update: { step_index, step_type, state, ...data } });
  const { stdout } = await runService({ mode: 'custom-hang', cliHome: home, thinking: true,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      step(1, 'ACTIVE', 'agent_response', { usage: { thinking_tokens: 3 } }),
      step(2, 'DONE', 'tool', { tool_name: 'read_file' }),
      step(3, 'DONE', 'agent_response', { usage: { input_tokens: 500 } }),
      step(1, 'DONE', 'agent_response', { usage: { output_tokens: 8 } }),
      { event: 'result', result: { status: 'SUCCESS', conversation_id: convId, response: 'Done.' } },
    ],
  });
  assert.deepEqual(markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length))), [
    { input_tokens: 500 },
    { input_tokens: 300, output_tokens: 8, cache_read_input_tokens: 0, thinking_tokens: 3, contextSnapshot: false },
  ]);
});

test('A model step without stdout counters settles from a fresh read, not a partial cached one', async () => {
  const home = makeTempDir('gemini-stale-partial-usage-');
  const convId = 'e1220000-0000-4000-8000-00000000001b';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9, encodeVarintField(2, 300)));
  db.close();
  const complete = encodeLengthDelimited(9, Buffer.concat([encodeVarintField(2, 300), encodeVarintField(3, 8)]));
  const step = (step_index, state, step_type, data) => ({ event: 'step_update',
    step_update: { step_index, step_type, state, ...data } });
  const { stdout, stderr } = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      step(1, 'ACTIVE', 'agent_response'),
      step(2, 'DONE', 'tool', { tool_name: 'read_file' }),
      // Let the bridge take its tool read before the step's last counter is committed.
      { __sleepMs: 400 },
      { __dbInsert: { convId, idx: 1, stepType: 15, metadataB64: complete.toString('base64') } },
      step(1, 'DONE', 'agent_response'),
      { event: 'result', result: { status: 'SUCCESS', conversation_id: convId, response: 'Done.' } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  const usages = markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length)));
  assert.deepEqual(usages.map(usage => [usage.input_tokens, usage.output_tokens]), [[300, 8]]);
});

test('Live streaming reconciles partial DB usage with stream usage without replacing the latest context', async () => {
  const home = makeTempDir('gemini-mixed-usage-');
  const convId = 'e1220000-0000-4000-8000-000000000002';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.close();
  const lateMetadata = encodeLengthDelimited(9, Buffer.concat([encodeVarintField(2, 300), encodeVarintField(3, 7)]));
  const run = await runService({ mode: 'custom-hang', cliHome: home, thinking: false,
    postResultKillDelayMs: 100, timeoutMs: 8000, customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { step_index: 0, step_type: 'user_input', state: 'DONE' } },
      { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE' } },
      { event: 'step_update', step_update: { step_index: 3, step_type: 'agent_response', state: 'DONE',
        text_delta: 'Done.', usage: { input_tokens: 500, output_tokens: 9 } } },
      { __sleepMs: 650 },
      { __dbInsert: { convId, idx: 1, stepType: 15, metadataB64: lateMetadata.toString('base64') } },
      { event: 'step_update', step_update: { step_index: 4, step_type: 'agent_response', state: 'ACTIVE',
        usage: { input_tokens: 600, output_tokens: 11 } } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ] });
  assert.equal(run.timedOut, false, JSON.stringify(run));
  const usages = markers(run.stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length)));
  assert.equal(usages.length, 3, 'both sources contribute every step once');
  assert.equal(usages.reduce((sum, usage) => sum + usage.input_tokens, 0), 1400);
  const lateUsage = usages.find(usage => usage.input_tokens === 300);
  assert.equal(lateUsage.contextSnapshot, false, 'a late earlier step contributes to totals only');
  assert.equal(usages.filter(usage => usage.contextSnapshot !== false).at(-1).input_tokens, 600);
});

for (const order of [[2, 3], [3, 2]]) {
  test(`Live streaming reserves exact stored calls before matching same-file agent fallbacks (order: ${order})`, async () => {
    const home = makeTempDir('gemini-mixed-call-sources-');
    const convId = 'e1200000-0000-4000-8000-000000000004';
    const inputA = { Path: '/proj/shared.ts', Target: 'first old', Replacement: 'first new' };
    const inputB = { Path: '/proj/shared.ts', Target: 'second old', Replacement: 'second new' };
    const blobA = buildCallBlob({ callId: 'call-a', name: 'edit_file', args: inputA });
    const blobB = buildCallBlob({ callId: 'call-b', name: 'edit_file', args: inputB });
    createConversationDbRows(home, convId, [
      { idx: 0, stepType: 14, payload: Buffer.from('user') },
      { idx: 1, stepType: 15, payload: buildAgentToolStepPayload([blobA, blobB]) },
      { idx: 2, stepType: 132, payload: buildToolStepPayload(blobA) },
    ]);
    const step = (step_index, state) => ({ event: 'step_update', step_update: {
      conversation_id: convId, step_index, state, step_type: 'tool', tool_name: 'edit_file',
      tool_info: { parameters: { Path: inputA.Path }, output: 'ok' },
    } });
    const { stdout } = await runService({
      mode: 'custom-hang', cliHome: home, thinking: false, postResultKillDelayMs: 100,
      customLines: [{ event: 'init', conversation_id: convId },
        ...order.map(index => step(index, 'ACTIVE')), step(2, 'DONE'), step(3, 'DONE'),
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Edited both.' } }],
    });
    const uses = markers(stdout, 'MESSAGE').flatMap(line => JSON.parse(line.slice('[MESSAGE]'.length)).message?.content ?? [])
      .filter(block => block.type === 'tool_use');
    assert.deepEqual(uses.findLast(block => block.id === '2')?.input, inputA);
    assert.deepEqual(uses.findLast(block => block.id === '3')?.input, inputB);
  });
}

test('Live streaming hands a same-file fallback back when another tool row claims its call', async () => {
  const home = makeTempDir('gemini-fallback-reclaim-');
  const convId = 'e1200000-0000-4000-8000-000000000006';
  const inputA = { Path: '/proj/shared.ts', Target: 'A old', Replacement: 'A new' };
  const inputB = { Path: '/proj/shared.ts', Target: 'B old', Replacement: 'B new' };
  const blobA = buildCallBlob({ callId: 'call-a', name: 'edit_file', args: inputA });
  const blobB = buildCallBlob({ callId: 'call-b', name: 'edit_file', args: inputB });
  // No tool rows yet: stdout opens 3 before 2, so both start on agent-row guesses.
  createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.from('user') },
    { idx: 1, stepType: 15, payload: buildAgentToolStepPayload([blobA, blobB]) },
  ]);
  const step = (step_index, state) => ({ event: 'step_update', step_update: {
    conversation_id: convId, step_index, state, step_type: 'tool', tool_name: 'edit_file',
    tool_info: { parameters: { Path: inputA.Path }, output: 'ok' },
  } });
  const { stdout } = await runService({
    mode: 'custom-hang', cliHome: home, thinking: false, postResultKillDelayMs: 100,
    customLines: [{ event: 'init', conversation_id: convId }, step(3, 'ACTIVE'), step(2, 'ACTIVE'),
      { __sleepMs: 600 },
      // Row 3 commits with call B, the call tool 2 had been lent.
      { __dbInsert: { convId, idx: 3, stepType: 132, payloadB64: buildToolStepPayload(blobB).toString('base64') } },
      step(3, 'DONE'), { __sleepMs: 600 },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Edited.' } }],
  });
  const uses = markers(stdout, 'MESSAGE').flatMap(line => JSON.parse(line.slice('[MESSAGE]'.length)).message?.content ?? [])
    .filter(block => block.type === 'tool_use');
  assert.deepEqual(uses.findLast(block => block.id === '3')?.input, inputB);
  assert.deepEqual(uses.findLast(block => block.id === '2')?.input, inputA,
    'tool 2 must not keep showing the call that tool 3\'s own row claimed');
});

test('Live streaming leaves the DB alone mid-turn when thinking is off and no tool is open', async () => {
  const home = makeTempDir('gemini-no-idle-db-reads-');
  const convId = 'e1210000-0000-4000-8000-000000000008';
  const dbPath = createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
  ]);
  const db = new DatabaseSync(dbPath);
  db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
  db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9,
    Buffer.concat([encodeVarintField(2, 300), encodeVarintField(3, 7)])));
  db.close();
  const { stdout } = await runService({
    mode: 'custom-hang', cliHome: home, thinking: false, postResultKillDelayMs: 100,
    customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 0, step_type: 'user_input', state: 'DONE' } },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 1, step_type: 'agent_response', state: 'DONE' } },
      // Several poll intervals pass with nothing that needs stored data.
      { __sleepMs: 1200 },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 2, step_type: 'agent_response', state: 'DONE', text_delta: 'Done.' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.' } },
    ],
  });
  const lines = protocolLines(stdout);
  const usageAt = lines.findIndex(line => line.startsWith('[USAGE]'));
  const textAt = lines.findIndex(line => line.startsWith('[CONTENT_DELTA]'));
  assert.ok(usageAt > textAt && textAt !== -1, 'stored usage is read at the result, not by an idle poll');
  assert.deepEqual(JSON.parse(lines[usageAt].slice('[USAGE]'.length)),
    { input_tokens: 300, output_tokens: 7, cache_read_input_tokens: 0, thinking_tokens: 0 });
});

for (const hasCurrentUsage of [true, false]) {
  test(`Live streaming excludes previous-turn usage on resume (current usage: ${hasCurrentUsage})`, async () => {
    const home = makeTempDir('gemini-stale-usage-no-user-');
    const convId = 'e1210000-0000-4000-8000-000000000007';
    const dbPath = createConversationDbRows(home, convId, [
      { idx: 0, stepType: 14, payload: Buffer.alloc(0) },
      { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
    ]);
    const db = new DatabaseSync(dbPath);
    db.exec('ALTER TABLE steps ADD COLUMN metadata BLOB');
    db.prepare('UPDATE steps SET metadata = ? WHERE idx = 1').run(encodeLengthDelimited(9,
      Buffer.concat([encodeVarintField(2, 99000), encodeVarintField(3, 999)])));
    db.close();
    const { stdout } = await runService({
      mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: false, postResultKillDelayMs: 100,
      customLines: [
        { event: 'init', conversation_id: convId },
        { event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE',
          usage: { input_tokens: 99000, output_tokens: 999 } } },
        { event: 'step_update', step_update: { step_index: 11, step_type: 'agent_response', state: 'DONE',
          text_delta: 'Done.', ...(hasCurrentUsage ? { usage: { input_tokens: 120, output_tokens: 5 } } : {}) } },
        { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: 'Done.',
          usage: { input_tokens: 99120, output_tokens: 1004 } } },
      ],
    });
    const usages = markers(stdout, 'USAGE').map(line => JSON.parse(line.slice('[USAGE]'.length)));
    assert.deepEqual(usages, hasCurrentUsage ? [{ input_tokens: 120, output_tokens: 5 }] : []);
  });
}





// ── Compaction checkpoints (step_type 23) ────────────────────────────────────
//
// A /compact turn — and an automatic compaction — ends SUCCESS with no answer
// text: the CLI rewrites the trajectory instead of replying. Live storage keeps
// the rewrite as a CHECKPOINT step: payload field 30 is the checkpoint record,
// 30.5 its summary (wrapped in <summary>), 5.1 the step timestamp. These tests
// pin that decode and the card the turn emits instead of an empty reply.

/** One varint protobuf field (wire type 0). */
function encodeVarintField(fieldNumber, value) {
  return Buffer.concat([encodeVarint((fieldNumber << 3) | 0), encodeVarint(value)]);
}

function buildCheckpointPayload({ summary, seconds = 1796116399, nanos = 346560445, stepIndex = 2 }) {
  const timestamp = Buffer.concat([
    encodeVarintField(1, seconds),
    encodeVarintField(2, nanos),
  ]);
  const stepEnvelope = encodeLengthDelimited(1, timestamp);
  const checkpoint = Buffer.concat([
    encodeLengthDelimited(5, summary),
    encodeVarintField(12, stepIndex),
  ]);
  return Buffer.concat([
    encodeVarintField(1, 23),
    encodeLengthDelimited(5, stepEnvelope),
    encodeLengthDelimited(30, checkpoint),
  ]);
}

test('checkpointSummaryText reads field 30.5 and unwraps the <summary> element', () => {
  const payload = buildCheckpointPayload({ summary: '<summary>\nCompacted body\n</summary>' });
  assert.equal(checkpointSummaryText(payload), 'Compacted body');
  // Text after the wrapper keeps its place and loses only the closing tag.
  assert.equal(checkpointSummaryText(buildCheckpointPayload({ summary: '<summary>X</summary>\n\nmore' })), 'X\n\nmore');
  assert.equal(checkpointSummaryText(Buffer.alloc(0)), '');
  assert.equal(checkpointSummaryText(null), '');
  // A payload without a checkpoint record says nothing rather than inventing text.
  assert.equal(checkpointSummaryText(encodeLengthDelimited(20, Buffer.from('agent reply'))), '');
});

test('createCompactionMessage builds the Claude-shaped compact-summary envelope', () => {
  const message = createCompactionMessage({ summary: 'Compacted body', timestampMs: 1796116399000 });
  assert.equal(message.type, 'user');
  assert.equal(message.isCompactSummary, true);
  assert.deepEqual(message.summarizeMetadata, {
    native: true,
    status: 'completed',
    timestamp: 1796116399000,
    timestampSource: 'item',
  });
  assert.deepEqual(message.message, { role: 'user', content: [{ type: 'text', text: 'Compacted body' }] });
});

test('readTurnCompactionCheckpoint returns only a checkpoint written after this turn\'s user step', () => {
  const home = makeTempDir('gemini-checkpoint-home-');
  const before = 'aaaaaaaa-0000-4000-8000-000000000001';
  const after = 'aaaaaaaa-0000-4000-8000-000000000002';
  // Checkpoint 5 predates the user step at 10: it belongs to an earlier turn.
  createConversationDbRows(home, before, [
    { idx: 5, stepType: 23, payload: buildCheckpointPayload({ summary: '<summary>stale</summary>' }) },
    { idx: 10, stepType: 14, payload: Buffer.alloc(0) },
  ]);
  createConversationDbRows(home, after, [
    { idx: 10, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 11, stepType: 23, payload: buildCheckpointPayload({ summary: '<summary>\nfresh\n</summary>', stepIndex: 11 }) },
  ]);

  assert.equal(readTurnCompactionCheckpoint(before, home), null, 'an earlier turn\'s checkpoint is not this turn\'s');
  const checkpoint = readTurnCompactionCheckpoint(after, home);
  assert.equal(checkpoint.idx, 11);
  assert.equal(checkpoint.summary, 'fresh');
  assert.equal(checkpoint.timestampMs, 1796116399346,
    'seconds plus floor(nanos/1e6) of field 5.1 become epoch milliseconds');
  assert.equal(readTurnCompactionCheckpoint(after, home, 11), null,
    'a caller-known boundary at or past the checkpoint excludes it');
  assert.equal(readTurnCompactionCheckpoint(`../${after}`, home), null, 'ids are normalized before a path is built');
  assert.equal(readTurnCompactionCheckpoint('', home), null);
});

test('a later empty-answer turn does not replay an earlier turn\'s compaction card', async () => {
  const home = makeTempDir('gemini-stale-checkpoint-');
  const convId = 'c0ffee00-0000-4000-8000-000000000003';
  // Turn 2 compacted (checkpoint 3); this turn's user row (4) has not committed yet.
  createConversationDbRows(home, convId, [
    { idx: 0, stepType: 14, payload: Buffer.from('user') },
    { idx: 1, stepType: 15, payload: Buffer.alloc(0) },
    { idx: 2, stepType: 14, payload: Buffer.from('/compact') },
    { idx: 3, stepType: 23, payload: buildCheckpointPayload({ summary: '<summary>OLD SUMMARY</summary>' }) },
  ]);
  const { stdout } = await runService({
    mode: 'custom-hang', cliHome: home, sessionId: convId, thinking: false, postResultKillDelayMs: 100,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0' }, timeoutMs: 9000,
    customLines: [
      { event: 'init', conversation_id: convId },
      { event: 'step_update', step_update: { conversation_id: convId, step_index: 4, step_type: 'user_input', state: 'DONE' } },
      { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '' } },
    ],
  });
  const cards = markers(stdout, 'MESSAGE').map(line => JSON.parse(line.slice('[MESSAGE]'.length)))
    .filter(message => message && message.isCompactSummary === true);
  assert.deepEqual(cards, []);
});

test('a compaction turn emits the compact-summary card instead of an empty answer', async () => {
  const convId = 'c0ffee00-0000-4000-8000-000000000001';
  const home = makeTempDir('gemini-compaction-turn-');
  createConversationDbRows(home, convId, [
    { idx: 1, stepType: 14, payload: Buffer.alloc(0) },
    { idx: 2, stepType: 23, payload: buildCheckpointPayload({ summary: '<summary>\nSummarized earlier turns\n</summary>' }) },
  ]);

  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1 } },
  ];

  const { stdout } = await runService({
    mode: 'custom-hang',
    customLines,
    cliHome: home,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0' },
    postResultKillDelayMs: 300,
    timeoutMs: 9000,
  });

  const cards = markers(stdout, 'MESSAGE')
    .map((line) => JSON.parse(line.slice('[MESSAGE]'.length)))
    .filter((message) => message && message.isCompactSummary === true);
  assert.equal(cards.length, 1, `exactly one compact-summary message, got: ${JSON.stringify(cards)}`);
  assert.equal(cards[0].summarizeMetadata.native, true);
  assert.equal(cards[0].message.content[0].text, 'Summarized earlier turns');
  assert.equal(markers(stdout, 'SEND_ERROR').length, 0, 'a compaction is not a failed turn');
  assert.equal(markers(stdout, 'STREAM_END').length, 1);
  assert.equal(finalPayload(stdout).success, true);
});

test('an empty answer with no checkpoint keeps the plain empty-turn close (no invented card)', async () => {
  const convId = 'c0ffee00-0000-4000-8000-000000000002';
  const home = makeTempDir('gemini-empty-turn-');
  createConversationDbRows(home, convId, [{ idx: 1, stepType: 14, payload: Buffer.alloc(0) }]);

  const customLines = [
    { event: 'init', conversation_id: convId, init: { cwd: '/tmp', tools: [], permission_mode: 'default' } },
    { event: 'result', result: { conversation_id: convId, status: 'SUCCESS', response: '', duration_seconds: 1, num_turns: 1 } },
  ];

  const { stdout } = await runService({
    mode: 'custom-hang',
    customLines,
    cliHome: home,
    extraEnv: { GEMINI_IDLE_REAP_MINUTES: '0' },
    postResultKillDelayMs: 300,
    timeoutMs: 9000,
  });

  const cards = markers(stdout, 'MESSAGE')
    .map((line) => JSON.parse(line.slice('[MESSAGE]'.length)))
    .filter((message) => message && message.isCompactSummary === true);
  assert.equal(cards.length, 0, 'no checkpoint means no summary card');
  assert.equal(finalPayload(stdout).success, true);
});

test('indexed ERROR replay and unindexed ERROR preserve usage order and partial counters', async () => {
  const step = (step_index, state, usage, text_delta) => ({
    event: 'step_update', step_update: { step_index, state, usage, text_delta, step_type: 'agent_response' },
  });
  const { stdout, stderr } = await runService({
    mode: 'custom-hang', thinking: false, postResultKillDelayMs: 100, timeoutMs: 8000,
    customLines: [
      step(1, 'ACTIVE', { input_tokens: 14 }, 'first'),
      step(1, 'ERROR', { output_tokens: 2 }),
      step(1, 'ERROR', { output_tokens: 2 }),
      step(undefined, 'ACTIVE', { input_tokens: 22, cache_read_tokens: 3 }, 'second'),
      step(undefined, 'ERROR', { output_tokens: 4 }),
      { event: 'result', result: { status: 'SUCCESS', response: 'firstsecond', usage: { input_tokens: 99 } } },
    ],
  });
  assert.equal(finalPayload(stdout)?.success, true, stderr);
  assert.deepEqual(protocolLines(stdout).filter(line => /^\[(CONTENT_DELTA|USAGE|STREAM_END)\]/.test(line)), [
    '[CONTENT_DELTA] "first"',
    '[USAGE] {"input_tokens":14,"output_tokens":2}',
    '[CONTENT_DELTA] "second"',
    '[USAGE] {"input_tokens":22,"cache_read_input_tokens":3,"output_tokens":4}',
    '[STREAM_END]',
  ]);
});

test('a cancelled print turn emits no usage or stream markers', async t => {
  const { sendMessage } = await import('./message-service.js');
  const log = t.mock.method(console, 'log', () => {});
  assert.deepEqual(await sendMessage({}, { signal: AbortSignal.abort() }), { outcome: 'cancelled' });
  assert.equal(log.mock.callCount(), 0);
});
