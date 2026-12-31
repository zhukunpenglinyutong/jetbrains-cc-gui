/**
 * Run the Claude Code CLI on a remote machine over SSH.
 *
 * The local daemon keeps driving the session through the Claude Agent SDK. Only
 * the CLI subprocess moves: the SDK's `spawnClaudeCodeProcess` hook starts the
 * system `ssh` client, which changes into the remote working directory and
 * execs `claude` with the arguments the SDK built. Messages, permission prompts,
 * hooks and settings all travel over the CLI's stdio control channel, so they
 * keep working unchanged.
 *
 * Secrets never appear on a command line:
 * - Provider environment (API key, base URL, model mapping) is written to the
 *   remote shell's stdin as `KEY=value` lines ahead of the SDK stream, and
 *   exported there before `claude` starts.
 * - A password is handed to `ssh` through SSH_ASKPASS and an environment
 *   variable of the local ssh process only.
 */
import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import { join } from 'path';
import { StringDecoder } from 'string_decoder';
import { killChildTree } from './cli-spawn.js';
import { getCodemossDir, getRealHomeDir } from './path-utils.js';

export const AUTH_METHODS = Object.freeze(['defaultKey', 'keyFile', 'password', 'pem']);

/** Default identity used by the `defaultKey` auth method, relative to the home directory. */
export const DEFAULT_IDENTITY_FILE = join('.ssh', 'id_rsa');

const PASSWORD_ENV = 'CCGUI_SSH_PASSWORD';
const STDERR_CLOSE_GRACE_MS = 2000;
const TEST_TIMEOUT_MS = 30000;

// Host names, ssh_config aliases, IPv4 and bracket-less IPv6. A leading '-' is
// refused so a host can never be read as an ssh option.
const HOST_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.:%-]*$/;
const USER_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

// Provider and CLI behaviour variables the remote CLI needs to act like a local one.
const FORWARDED_ENV_PREFIXES = ['ANTHROPIC_', 'CLAUDE_CODE_', 'CLAUDE_AGENT_SDK_', 'AWS_', 'VERTEX_', 'CLOUD_ML_', 'DISABLE_', 'MCP_'];
const FORWARDED_ENV_NAMES = new Set(['API_TIMEOUT_MS', 'MAX_THINKING_TOKENS', 'BASH_DEFAULT_TIMEOUT_MS', 'BASH_MAX_TIMEOUT_MS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY']);
// Local paths and local-only switches mean nothing on the remote machine.
const LOCAL_ONLY_ENV_NAMES = new Set([
  'CLAUDE_CODE_PATH', 'CLAUDE_CODE_GIT_BASH_PATH', 'CLAUDE_CODE_TMPDIR', 'CLAUDE_CODE_USE_STDIN',
  'AWS_PROFILE', 'AWS_CONFIG_FILE', 'AWS_SHARED_CREDENTIALS_FILE',
]);
const LOCAL_PATH_NAME_PATTERN = /(_DIR|_PATH|_FILE|_HOME)$/;

// Where a user-installed CLI usually lives when a non-interactive shell has a short PATH.
const EXTRA_REMOTE_PATH = '$HOME/.local/bin:$HOME/.claude/local:$HOME/.npm-global/bin:/usr/local/bin';

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function hasControlCharacters(value) {
  // eslint-disable-next-line no-control-regex
  return /[\u0000-\u001f]/.test(value);
}

/**
 * Validate the `remoteTarget` request parameter.
 *
 * @param {unknown} raw - `params.remoteTarget` from Java
 * @returns {null | {
 *   id: string, host: string, port: number, user: string, remoteDir: string,
 *   claudeCommand: string, authMethod: string, keyPath: string|null, password: string|null
 * }} null when the request runs locally
 * @throws {Error} when a target is present but unusable
 */
export function normalizeRemoteTarget(raw) {
  if (raw == null || raw === '') return null;
  if (typeof raw !== 'object') throw new Error('Invalid SSH connection.');

  const host = nonEmptyString(raw.host);
  if (!host || !HOST_PATTERN.test(host)) throw new Error('Invalid SSH host.');
  const user = nonEmptyString(raw.user);
  if (!user || !USER_PATTERN.test(user)) throw new Error('Invalid SSH user name.');
  const port = raw.port == null || raw.port === '' ? 22 : Number(raw.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid SSH port.');
  const remoteDir = nonEmptyString(raw.remoteDir);
  if (!remoteDir || hasControlCharacters(remoteDir)) throw new Error('Invalid remote working folder.');
  const claudeCommand = nonEmptyString(raw.claudeCommand) || 'claude';
  if (hasControlCharacters(claudeCommand)) throw new Error('Invalid remote Claude command.');

  const authMethod = nonEmptyString(raw.authMethod) || 'defaultKey';
  if (!AUTH_METHODS.includes(authMethod)) throw new Error(`Unsupported SSH auth method: ${authMethod}`);
  let keyPath = null;
  let password = null;
  if (authMethod === 'keyFile' || authMethod === 'pem') {
    keyPath = nonEmptyString(raw.keyPath);
    if (!keyPath || hasControlCharacters(keyPath)) throw new Error('Choose the private key file for this SSH connection.');
  } else if (authMethod === 'password') {
    password = typeof raw.password === 'string' && raw.password !== '' ? raw.password : null;
    if (!password) throw new Error('The password for this SSH connection is missing. Edit the connection and enter it again.');
    if (/[\r\n]/.test(password)) throw new Error('SSH passwords cannot contain line breaks.');
  }

  return {
    id: nonEmptyString(raw.id) || `${user}@${host}:${port}`,
    host,
    port,
    user,
    remoteDir,
    claudeCommand,
    authMethod,
    keyPath,
    password,
  };
}

/**
 * The part of a target that decides which process a runtime talks to. Goes into
 * the runtime signature, so it must never contain the password.
 */
export function remoteTargetSignature(target) {
  if (!target) return null;
  return {
    host: target.host,
    port: target.port,
    user: target.user,
    remoteDir: target.remoteDir,
    claudeCommand: target.claudeCommand,
    authMethod: target.authMethod,
    keyPath: target.keyPath,
  };
}

/** Short label for logs and error messages. */
export function describeRemoteTarget(target) {
  return `${target.user}@${target.host}${target.port === 22 ? '' : `:${target.port}`}:${target.remoteDir}`;
}

/** Quote one word for a POSIX shell. */
export function shellQuote(value) {
  const text = String(value);
  if (text !== '' && /^[A-Za-z0-9_@%+=:,./-]+$/.test(text)) return text;
  return `'${text.replace(/'/g, `'\\''`)}'`;
}

/** Quote a remote path, keeping a leading `~` or `~/` expandable. */
export function remotePathQuote(value) {
  if (value === '~') return '"$HOME"';
  if (value.startsWith('~/')) return `"$HOME"/${shellQuote(value.slice(2))}`;
  return shellQuote(value);
}

/**
 * Environment the remote CLI should see: provider and CLI behaviour variables
 * from the SDK's env, without local paths.
 *
 * @param {Record<string, string|undefined>} env - the env the SDK built for the CLI
 * @returns {Array<[string, string]>}
 */
export function selectForwardedEnv(env = {}) {
  const entries = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string' || !ENV_NAME_PATTERN.test(name)) continue;
    if (/[\r\n\u0000]/.test(value)) continue;
    if (LOCAL_ONLY_ENV_NAMES.has(name) || LOCAL_PATH_NAME_PATTERN.test(name)) continue;
    if (!FORWARDED_ENV_NAMES.has(name) && !FORWARDED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))) continue;
    entries.push([name, value]);
  }
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

/** The `KEY=value` lines, ended by an empty line, that the remote shell reads before starting the CLI. */
export function buildEnvPreamble(entries) {
  return entries.map(([name, value]) => `${name}=${value}\n`).join('') + '\n';
}

/**
 * Shell script run by the remote login shell.
 *
 * @param {object} target - from normalizeRemoteTarget
 * @param {string} body - what to run once inside the working folder
 * @param {{ readEnv?: boolean }} [options]
 */
function wrapRemoteScript(target, body, { readEnv = false } = {}) {
  const parts = [`export PATH="$PATH:${EXTRA_REMOTE_PATH}"`];
  if (readEnv) {
    // `read` takes one byte at a time from a pipe, so the CLI still gets every
    // byte of the SDK stream that follows the empty line.
    parts.push('while IFS= read -r __ccgui_env && [ -n "$__ccgui_env" ]; do export "$__ccgui_env"; done');
  }
  parts.push(`cd -- ${remotePathQuote(target.remoteDir)} || { echo "CCGUI_REMOTE_NO_DIR" >&2; exit 3; }`);
  parts.push(body);
  // A login shell picks up the PATH set in ~/.profile, where installers put the CLI.
  return `exec /bin/sh -lc ${shellQuote(parts.join('; '))}`;
}

/** Remote command that starts the CLI with the SDK's arguments. */
export function buildRemoteClaudeCommand(target, args = []) {
  const command = [remotePathQuote(target.claudeCommand), ...args.map(shellQuote)].join(' ');
  return wrapRemoteScript(target, `exec ${command}`, { readEnv: true });
}

/** Remote command used by "Test connection". */
export function buildRemoteProbeCommand(target) {
  const claude = remotePathQuote(target.claudeCommand);
  return wrapRemoteScript(
    target,
    `command -v ${claude} >/dev/null 2>&1 || { echo "CCGUI_REMOTE_NO_CLAUDE" >&2; exit 4; }; ${claude} --version`,
  );
}

function expandLocalHome(path, homeDir) {
  if (path === '~') return homeDir;
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homeDir, path.slice(2));
  return path;
}

/**
 * Arguments for the local `ssh` client.
 *
 * @param {object} target - from normalizeRemoteTarget
 * @param {string} remoteCommand
 * @param {{ homeDir?: string }} [options]
 */
export function buildSshArgs(target, remoteCommand, { homeDir = getRealHomeDir() } = {}) {
  const args = [
    '-T',
    '-p', String(target.port),
    '-l', target.user,
    '-o', 'StrictHostKeyChecking=accept-new',
    '-o', 'ConnectTimeout=20',
    '-o', 'ServerAliveInterval=30',
    '-o', 'ServerAliveCountMax=4',
  ];
  if (target.authMethod === 'password') {
    args.push(
      '-o', 'BatchMode=no',
      '-o', 'PubkeyAuthentication=no',
      '-o', 'PreferredAuthentications=password,keyboard-interactive',
      '-o', 'NumberOfPasswordPrompts=1',
    );
  } else {
    // Never wait for a prompt nobody can answer.
    args.push('-o', 'BatchMode=yes');
    if (target.authMethod === 'defaultKey') {
      // An agent or ~/.ssh/config identity still works alongside id_rsa.
      args.push('-i', join(homeDir, DEFAULT_IDENTITY_FILE));
    } else {
      args.push('-i', expandLocalHome(target.keyPath, homeDir), '-o', 'IdentitiesOnly=yes');
    }
  }
  args.push(target.host, remoteCommand);
  return args;
}

/**
 * Write (once) the helper ssh runs to read the password. It only prints an
 * environment variable, so the file itself holds no secret.
 *
 * @param {{ dir?: string, platform?: string }} [options] - test hooks
 * @returns {string} path of the helper
 */
export function ensureAskpassHelper({ dir = join(getCodemossDir(), 'ssh'), platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const file = join(dir, windows ? 'askpass.cmd' : 'askpass.sh');
  const content = windows
    ? `@echo off\r\nsetlocal EnableDelayedExpansion\r\necho(!${PASSWORD_ENV}!\r\n`
    : `#!/bin/sh\nprintf '%s\\n' "$${PASSWORD_ENV}"\n`;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  let current = null;
  try {
    current = fs.readFileSync(file, 'utf8');
  } catch {
    // not written yet
  }
  if (current !== content) {
    fs.writeFileSync(file, content, { mode: 0o700 });
  }
  if (!windows) fs.chmodSync(file, 0o700);
  return file;
}

/** Environment of the local ssh process. */
export function buildSshProcessEnv(target, baseEnv = process.env, askpassHelper = ensureAskpassHelper) {
  const env = { ...baseEnv };
  delete env[PASSWORD_ENV];
  if (target.authMethod === 'password') {
    env[PASSWORD_ENV] = target.password;
    env.SSH_ASKPASS = askpassHelper();
    env.SSH_ASKPASS_REQUIRE = 'force';
    // OpenSSH before 8.4 ignores SSH_ASKPASS_REQUIRE and wants a display.
    if (!env.DISPLAY) env.DISPLAY = 'ccgui:0';
  }
  return env;
}

/**
 * Turn ssh / remote shell failures into a sentence the user can act on.
 *
 * @param {string} stderrText
 * @param {number|null} exitCode
 * @param {object} target
 */
export function explainRemoteFailure(stderrText, exitCode, target) {
  const text = stderrText || '';
  const where = describeRemoteTarget(target);
  if (text.includes('CCGUI_REMOTE_NO_DIR')) return `The remote folder ${target.remoteDir} does not exist on ${target.host}.`;
  if (text.includes('CCGUI_REMOTE_NO_CLAUDE') || exitCode === 127) {
    return `"${target.claudeCommand}" was not found on ${target.host}. Install Claude Code there or set the full path of the remote Claude command.`;
  }
  if (/Permission denied/i.test(text)) return `${where}: authentication failed. Check the user name, key or password.`;
  if (/UNPROTECTED PRIVATE KEY FILE/i.test(text)) return `ssh refused the key file because its permissions are too open. Run chmod 600 on it.`;
  if (/Could not resolve hostname|Name or service not known|nodename nor servname/i.test(text)) return `Cannot resolve the host ${target.host}.`;
  if (/Connection refused/i.test(text)) return `${target.host} refused the connection on port ${target.port}.`;
  if (/timed out/i.test(text)) return `Connection to ${target.host} timed out.`;
  if (/REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(text)) return `The host key of ${target.host} changed. Verify the host and update ~/.ssh/known_hosts.`;
  if (/ENOENT/.test(text)) return 'The ssh client was not found. Install OpenSSH and make sure ssh is on the PATH.';
  const lastLine = text.trim().split(/\r?\n/).filter(Boolean).pop();
  return lastLine ? `${where}: ${lastLine}` : `${where}: ssh exited with code ${exitCode}.`;
}

/**
 * Build the SDK's `spawnClaudeCodeProcess` for a remote target.
 *
 * Behaves like the SDK's own spawn: piped stdio, stderr forwarded to the
 * `stderr` option, an exit event that follows the end of stderr, and the abort
 * signal. Killing ssh closes the channel, and the remote CLI ends with it.
 *
 * @param {object} target - from normalizeRemoteTarget
 * @param {object} [options]
 * @param {(text: string) => void} [options.stderr] - the query's `stderr` option
 * @param {typeof spawn} [options.spawnFn] - test hook
 * @param {(child: object, label: string) => void} [options.killTree] - test hook
 * @param {() => string} [options.askpassHelper] - test hook
 * @param {string} [options.homeDir] - test hook
 * @param {number} [options.stderrGraceMs] - test hook
 */
export function createSshRemoteSpawner(target, {
  stderr,
  spawnFn = spawn,
  killTree = killChildTree,
  askpassHelper = ensureAskpassHelper,
  homeDir,
  stderrGraceMs = STDERR_CLOSE_GRACE_MS,
} = {}) {
  const forwardStderr = typeof stderr === 'function'
    ? stderr
    : (text) => {
      const trimmed = text.trim();
      if (trimmed) console.error(`[SSH-STDERR] ${trimmed}`);
    };

  return ({ args = [], env, signal }) => {
    const remoteCommand = buildRemoteClaudeCommand(target, args);
    const sshArgs = buildSshArgs(target, remoteCommand, homeDir ? { homeDir } : {});
    console.log(`[SSH] Starting Claude Code on ${describeRemoteTarget(target)}`);
    const child = spawnFn('ssh', sshArgs, {
      env: buildSshProcessEnv(target, process.env, askpassHelper),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const events = new EventEmitter();
    let killed = false;

    // Queued ahead of anything the SDK writes, so the remote shell reads it first.
    child.stdin.write(buildEnvPreamble(selectForwardedEnv(env)));

    const decoder = new StringDecoder('utf8');
    child.stderr.on('data', (chunk) => {
      try {
        forwardStderr(decoder.write(chunk));
      } catch (error) {
        console.error('[WARN][ssh] stderr handler failed:', error?.message || error);
      }
    });
    child.stderr.on('error', () => { /* a closed pipe is reported by the exit event */ });

    let exited = false;
    let stderrClosed = false;
    let delivered = false;
    let graceTimer;
    const deliverExit = () => {
      if (delivered) return;
      delivered = true;
      clearTimeout(graceTimer);
      events.emit('exit', child.exitCode, child.signalCode);
    };
    child.stderr.once('close', () => {
      stderrClosed = true;
      if (exited) deliverExit();
    });
    child.once('exit', () => {
      exited = true;
      if (stderrClosed) {
        deliverExit();
        return;
      }
      graceTimer = setTimeout(deliverExit, stderrGraceMs);
      graceTimer.unref?.();
    });
    child.on('error', (error) => events.emit('error', error));

    const killOnce = () => {
      if (killed) return true;
      killed = true;
      killTree(child, 'ssh-remote');
      return true;
    };
    if (signal) {
      if (signal.aborted) killOnce();
      else signal.addEventListener('abort', killOnce, { once: true });
    }

    return {
      stdin: child.stdin,
      stdout: child.stdout,
      get killed() { return killed; },
      get exitCode() { return child.exitCode; },
      get signalCode() { return child.signalCode; },
      kill: killOnce,
      on: events.on.bind(events),
      once: events.once.bind(events),
      off: events.off.bind(events),
    };
  };
}

/**
 * SDK query options that run the CLI on the remote target. `pathToClaudeCodeExecutable`
 * is a bare name so the SDK hands over the CLI arguments without a local script path;
 * the spawner replaces it with the remote command.
 */
export function remoteSdkOptions(target, hooks = {}) {
  return {
    pathToClaudeCodeExecutable: 'claude',
    spawnClaudeCodeProcess: createSshRemoteSpawner(target, hooks),
  };
}

/**
 * Connect, enter the remote folder and ask the remote CLI for its version.
 *
 * @param {unknown} rawTarget - `remoteTarget` parameter
 * @param {{ spawnFn?: typeof spawn, timeoutMs?: number, askpassHelper?: () => string, homeDir?: string }} [hooks]
 * @returns {Promise<{ success: boolean, version?: string, error?: string }>}
 */
export function testRemoteConnection(rawTarget, {
  spawnFn = spawn,
  timeoutMs = TEST_TIMEOUT_MS,
  askpassHelper = ensureAskpassHelper,
  homeDir,
} = {}) {
  let target;
  try {
    target = normalizeRemoteTarget(rawTarget);
  } catch (error) {
    return Promise.resolve({ success: false, error: error.message });
  }
  if (!target) return Promise.resolve({ success: false, error: 'No SSH connection given.' });

  return new Promise((resolve) => {
    let stdout = '';
    let stderrText = '';
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    let child;
    try {
      child = spawnFn('ssh', buildSshArgs(target, buildRemoteProbeCommand(target), homeDir ? { homeDir } : {}), {
        env: buildSshProcessEnv(target, process.env, askpassHelper),
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      finish({ success: false, error: explainRemoteFailure(String(error?.message || error), null, target) });
      return;
    }
    const timer = setTimeout(() => {
      killChildTree(child, 'ssh-test');
      finish({ success: false, error: `Connection to ${target.host} timed out.` });
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderrText += chunk.toString(); });
    child.on('error', (error) => {
      finish({ success: false, error: explainRemoteFailure(`${stderrText}\n${error?.code || ''} ${error?.message || ''}`, null, target) });
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish({ success: true, version: stdout.trim().split(/\r?\n/).pop() || '' });
      } else {
        finish({ success: false, error: explainRemoteFailure(stderrText, code, target) });
      }
    });
  });
}
