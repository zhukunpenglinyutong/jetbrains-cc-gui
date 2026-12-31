import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildEnvPreamble,
  buildRemoteClaudeCommand,
  buildSshArgs,
  buildSshProcessEnv,
  createSshRemoteSpawner,
  ensureAskpassHelper,
  explainRemoteFailure,
  normalizeRemoteTarget,
  remoteTargetSignature,
  selectForwardedEnv,
  shellQuote,
  testRemoteConnection,
} from './ssh-remote.js';

const BASE = { host: 'dev.example.com', user: 'ubuntu', remoteDir: '/srv/app' };

function fakeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  return child;
}

test('normalizeRemoteTarget: absent target runs locally', () => {
  assert.equal(normalizeRemoteTarget(undefined), null);
  assert.equal(normalizeRemoteTarget(null), null);
  assert.equal(normalizeRemoteTarget(''), null);
});

test('normalizeRemoteTarget: fills defaults', () => {
  const target = normalizeRemoteTarget(BASE);
  assert.equal(target.port, 22);
  assert.equal(target.authMethod, 'defaultKey');
  assert.equal(target.claudeCommand, 'claude');
  assert.equal(target.keyPath, null);
  assert.equal(target.password, null);
});

test('normalizeRemoteTarget: refuses values ssh could read as options or that break the shell', () => {
  assert.throws(() => normalizeRemoteTarget({ ...BASE, host: '-oProxyCommand=touch /tmp/x' }), /host/);
  assert.throws(() => normalizeRemoteTarget({ ...BASE, user: '-l root' }), /user/);
  assert.throws(() => normalizeRemoteTarget({ ...BASE, port: 70000 }), /port/);
  assert.throws(() => normalizeRemoteTarget({ ...BASE, remoteDir: '/srv\nrm -rf ~' }), /folder/);
  assert.throws(() => normalizeRemoteTarget({ ...BASE, authMethod: 'kerberos' }), /auth method/);
  assert.throws(() => normalizeRemoteTarget({ ...BASE, authMethod: 'pem' }), /key file/);
  assert.throws(() => normalizeRemoteTarget({ ...BASE, authMethod: 'password' }), /password/);
});

test('remoteTargetSignature never carries the password', () => {
  const target = normalizeRemoteTarget({ ...BASE, authMethod: 'password', password: 's3cret' });
  assert.equal(JSON.stringify(remoteTargetSignature(target)).includes('s3cret'), false);
});

test('shellQuote survives a real POSIX shell', () => {
  for (const value of ['plain', "it's", 'a b', '$HOME', '`id`', '"x"', '', '--flag=1;rm']) {
    const out = execFileSync('/bin/sh', ['-c', `printf '%s' ${shellQuote(value)}`]).toString();
    assert.equal(out, value);
  }
});

test('buildSshArgs: default key uses ~/.ssh/id_rsa and never prompts', () => {
  const target = normalizeRemoteTarget(BASE);
  const args = buildSshArgs(target, 'CMD', { homeDir: '/home/me' });
  assert.deepEqual(args.slice(0, 5), ['-T', '-p', '22', '-l', 'ubuntu']);
  assert.ok(args.includes('BatchMode=yes'));
  assert.equal(args[args.indexOf('-i') + 1], path.join('/home/me', '.ssh', 'id_rsa'));
  assert.equal(args.includes('IdentitiesOnly=yes'), false);
  assert.deepEqual(args.slice(-2), ['dev.example.com', 'CMD']);
});

test('buildSshArgs: key file and pem use only that identity, with ~ expanded', () => {
  for (const authMethod of ['keyFile', 'pem']) {
    const target = normalizeRemoteTarget({ ...BASE, authMethod, keyPath: '~/keys/aws.pem', port: 2222 });
    const args = buildSshArgs(target, 'CMD', { homeDir: '/home/me' });
    assert.equal(args[args.indexOf('-i') + 1], path.join('/home/me', 'keys/aws.pem'));
    assert.ok(args.includes('IdentitiesOnly=yes'));
    assert.equal(args[args.indexOf('-p') + 1], '2222');
  }
});

test('buildSshArgs: password auth disables keys and batch mode', () => {
  const target = normalizeRemoteTarget({ ...BASE, authMethod: 'password', password: 'pw' });
  const args = buildSshArgs(target, 'CMD', { homeDir: '/home/me' });
  assert.ok(args.includes('BatchMode=no'));
  assert.ok(args.includes('PubkeyAuthentication=no'));
  assert.equal(args.includes('-i'), false);
  assert.equal(args.join(' ').includes('pw'), false);
});

test('buildSshProcessEnv: password only reaches ssh through askpass env', () => {
  const target = normalizeRemoteTarget({ ...BASE, authMethod: 'password', password: 'pw' });
  const env = buildSshProcessEnv(target, { PATH: '/bin' }, () => '/tmp/askpass.sh');
  assert.equal(env.CCGUI_SSH_PASSWORD, 'pw');
  assert.equal(env.SSH_ASKPASS, '/tmp/askpass.sh');
  assert.equal(env.SSH_ASKPASS_REQUIRE, 'force');

  const keyEnv = buildSshProcessEnv(normalizeRemoteTarget(BASE), { CCGUI_SSH_PASSWORD: 'stale' }, () => 'unused');
  assert.equal('CCGUI_SSH_PASSWORD' in keyEnv, false);
  assert.equal('SSH_ASKPASS' in keyEnv, false);
});

test('ensureAskpassHelper prints the password from the environment, not from the file', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccgui-askpass-'));
  try {
    const helper = ensureAskpassHelper({ dir });
    assert.equal(fs.readFileSync(helper, 'utf8').includes('hunter2'), false);
    const out = execFileSync(helper, [], { env: { CCGUI_SSH_PASSWORD: "it's hunter2" } }).toString();
    assert.equal(out, "it's hunter2\n");
    assert.equal(fs.statSync(helper).mode & 0o077, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectForwardedEnv keeps provider settings and drops local paths and unrelated variables', () => {
  const entries = selectForwardedEnv({
    ANTHROPIC_API_KEY: 'sk-1',
    ANTHROPIC_BASE_URL: 'https://proxy.example',
    CLAUDE_CODE_ENTRYPOINT: 'sdk-ts',
    CLAUDE_CODE_PATH: '/Users/me/bin/claude',
    CLAUDE_CONFIG_DIR: '/Users/me/.claude',
    CLAUDE_CODE_TMPDIR: '/tmp',
    HOME: '/Users/me',
    PATH: '/usr/bin',
    GITHUB_TOKEN: 'ghp',
    MAX_THINKING_TOKENS: '1000',
    ANTHROPIC_CUSTOM_HEADERS: 'a: b\nc: d',
  });
  assert.deepEqual(entries.map(([name]) => name), [
    'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_ENTRYPOINT', 'MAX_THINKING_TOKENS',
  ]);
});

test('remote command reads env from stdin, enters the folder and execs claude with every SDK arg', () => {
  const target = normalizeRemoteTarget({ ...BASE, remoteDir: "~/my project's", claudeCommand: '~/.local/bin/claude' });
  const remote = buildRemoteClaudeCommand(target, ['--model', 'claude-opus', '--append', "it's a test"]);
  assert.ok(remote.startsWith('exec /bin/sh -lc '));
  // The command never carries the provider env: that travels over stdin.
  assert.equal(remote.includes('sk-'), false);
});

test('remote command runs as expected in a real shell', { skip: process.platform === 'win32' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ccgui remote's-"));
  try {
    const bin = path.join(root, 'fake-claude');
    fs.writeFileSync(bin, '#!/bin/sh\nprintf "cwd=%s\\n" "$PWD"; printf "key=%s\\n" "$ANTHROPIC_API_KEY"; for a in "$@"; do printf "arg=%s\\n" "$a"; done; cat\n', { mode: 0o755 });
    const target = normalizeRemoteTarget({ ...BASE, remoteDir: root, claudeCommand: bin });
    const remote = buildRemoteClaudeCommand(target, ['--x', "it's $HOME"]);
    const input = buildEnvPreamble([['ANTHROPIC_API_KEY', 'sk-test']]) + '{"type":"user"}\n';
    const [cwdLine, ...rest] = execFileSync('/bin/sh', ['-c', remote], { input }).toString().split('\n');
    assert.equal(fs.realpathSync(cwdLine.replace(/^cwd=/, '')), fs.realpathSync(root));
    assert.deepEqual(rest, ['key=sk-test', 'arg=--x', "arg=it's $HOME", '{"type":"user"}', '']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('remote command reports a missing folder', { skip: process.platform === 'win32' }, () => {
  const target = normalizeRemoteTarget({ ...BASE, remoteDir: '/nonexistent/ccgui-test' });
  let stderr = '';
  try {
    execFileSync('/bin/sh', ['-c', buildRemoteClaudeCommand(target, [])], { input: '\n', stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    stderr = error.stderr.toString();
  }
  assert.match(explainRemoteFailure(stderr, 3, target), /does not exist/);
});

test('createSshRemoteSpawner starts ssh, writes the env preamble first and forwards stderr', async () => {
  const child = fakeChild();
  const calls = [];
  const stderrLines = [];
  const spawner = createSshRemoteSpawner(normalizeRemoteTarget(BASE), {
    spawnFn: (file, args, options) => { calls.push({ file, args, options }); return child; },
    stderr: (text) => stderrLines.push(text),
    homeDir: '/home/me',
    askpassHelper: () => '/unused',
  });
  const proc = spawner({ command: 'claude', args: ['--verbose'], env: { ANTHROPIC_API_KEY: 'sk-1', HOME: '/Users/me' } });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'ssh');
  assert.equal(calls[0].args.at(-2), 'dev.example.com');
  assert.match(calls[0].args.at(-1), /--verbose/);
  assert.equal(calls[0].args.join(' ').includes('sk-1'), false);

  proc.stdin.write('{"sdk":1}\n');
  const written = child.stdin.read().toString();
  assert.equal(written, 'ANTHROPIC_API_KEY=sk-1\n\n{"sdk":1}\n');

  child.stderr.write('Warning: Permanently added host');
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(stderrLines, ['Warning: Permanently added host']);

  const exited = new Promise((resolve) => proc.once('exit', (code) => resolve(code)));
  child.exitCode = 0;
  child.emit('exit', 0, null);
  child.stderr.end();
  child.stderr.emit('close');
  assert.equal(await exited, 0);
});

test('createSshRemoteSpawner kills ssh on abort', () => {
  const child = fakeChild();
  const killed = [];
  const controller = new AbortController();
  const spawner = createSshRemoteSpawner(normalizeRemoteTarget(BASE), {
    spawnFn: () => child,
    killTree: (target, label) => killed.push(label),
    homeDir: '/home/me',
  });
  const proc = spawner({ command: 'claude', args: [], env: {}, signal: controller.signal });
  controller.abort();
  assert.deepEqual(killed, ['ssh-remote']);
  assert.equal(proc.killed, true);
});

test('testRemoteConnection reports the remote version', async () => {
  const child = fakeChild();
  const pending = testRemoteConnection(BASE, { spawnFn: () => child, homeDir: '/home/me' });
  child.stdout.write('2.1.299 (Claude Code)\n');
  child.emit('close', 0);
  assert.deepEqual(await pending, { success: true, version: '2.1.299 (Claude Code)' });
});

test('testRemoteConnection explains an authentication failure', async () => {
  const child = fakeChild();
  const pending = testRemoteConnection(BASE, { spawnFn: () => child, homeDir: '/home/me' });
  child.stderr.write('ubuntu@dev.example.com: Permission denied (publickey).\n');
  await new Promise((resolve) => setImmediate(resolve));
  child.emit('close', 255);
  const result = await pending;
  assert.equal(result.success, false);
  assert.match(result.error, /authentication failed/);
});

test('testRemoteConnection rejects an invalid target without spawning', async () => {
  let spawned = false;
  const result = await testRemoteConnection({ ...BASE, host: '-x' }, { spawnFn: () => { spawned = true; } });
  assert.equal(spawned, false);
  assert.equal(result.success, false);
});
