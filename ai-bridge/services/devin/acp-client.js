/**
 * Minimal Agent Client Protocol (ACP) client for `devin acp`.
 *
 * Transport: newline-delimited JSON-RPC 2.0 over stdio. The client sends
 * requests (`initialize`, `session/new`, `session/load`, `session/prompt`, ...)
 * and notifications (`session/cancel`); the agent streams `session/update`
 * notifications and may call back into the client (`session/request_permission`).
 */

import { spawn } from 'child_process';
import { createInterface } from 'readline';
import { resolveCliSpawn } from '../../utils/cli-path.js';
import { killChildTree } from '../../utils/cli-spawn.js';

const STDERR_TAIL_CHARS = 4000;
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
const DEFAULT_CLOSE_GRACE_MS = 3_000;

export const METHOD_NOT_FOUND = -32601;

export class DevinAcpError extends Error {
  constructor(message, { code, data } = {}) {
    super(message);
    this.name = 'DevinAcpError';
    if (code !== undefined) this.code = code;
    if (data !== undefined) this.data = data;
  }
}

/** Human-readable text for a JSON-RPC error object. */
export function describeRpcError(error, method) {
  if (!error || typeof error !== 'object') return `Devin rejected "${method}"`;
  const message = typeof error.message === 'string' && error.message ? error.message : `Devin rejected "${method}"`;
  const data = typeof error.data === 'string' ? error.data
    : (error.data && typeof error.data === 'object' && typeof error.data.message === 'string' ? error.data.message : '');
  return data && data !== message ? `${message}: ${data}` : message;
}

export class DevinAcpClient {
  #bin;
  #args;
  #cwd;
  #env;
  #onNotification;
  #onRequest;
  #forwardStderr;
  #child = null;
  #exit = null;
  #exited;
  #resolveExited;
  #pending = new Map();
  #nextId = 1;
  #stderrTail = '';
  #failure = null;

  /**
   * @param {object} options
   * @param {string} options.bin resolved `devin` binary
   * @param {string[]} [options.args] defaults to `['acp']`
   * @param {string} options.cwd
   * @param {NodeJS.ProcessEnv} [options.env]
   * @param {(method: string, params: any) => void} [options.onNotification]
   * @param {(method: string, params: any) => Promise<any>|any} [options.onRequest]
   *   agent → client requests; the resolved value is the JSON-RPC result, a
   *   thrown error becomes a JSON-RPC error (METHOD_NOT_FOUND when unhandled)
   * @param {boolean} [options.forwardStderr] mirror the agent's stderr (tracing logs) to ours
   */
  constructor({ bin, args = ['acp'], cwd, env = process.env, onNotification, onRequest, forwardStderr = false }) {
    this.#bin = bin;
    this.#args = args;
    this.#cwd = cwd;
    this.#env = env;
    this.#onNotification = onNotification;
    this.#onRequest = onRequest;
    this.#forwardStderr = forwardStderr;
    this.#exited = new Promise((resolve) => {
      this.#resolveExited = resolve;
    });
  }

  /** Resolves `{ code, signal }` once the process is gone (also after a failed spawn). */
  get exited() {
    return this.#exited;
  }

  get stderrTail() {
    return this.#stderrTail;
  }

  get running() {
    return Boolean(this.#child) && !this.#exit;
  }

  start() {
    if (this.#child) return;
    try {
      const invocation = resolveCliSpawn(this.#bin, this.#args, {
        cwd: this.#cwd,
        env: this.#env,
        stdio: ['pipe', 'pipe', 'pipe'],
        // Own process group so killChildTree also reaches the tools devin spawned.
        detached: process.platform !== 'win32',
      });
      this.#child = spawn(invocation.file, invocation.args, invocation.options);
    } catch (error) {
      this.#fail(new DevinAcpError(`Failed to start Devin CLI (${this.#bin}): ${error?.message || error}`));
      this.#settleExit({ code: null, signal: null });
      return;
    }

    const child = this.#child;
    child.on('error', (error) => {
      const failure = new DevinAcpError(error?.code === 'ENOENT'
        ? 'Devin CLI not found. See the installation guide in CLI Settings and make sure devin is on PATH.'
        : (error?.message || String(error)));
      if (error?.code) failure.code = error.code;
      this.#fail(failure);
      if (child.pid === undefined) this.#settleExit({ code: null, signal: null });
    });
    child.on('close', (code, signal) => {
      const exit = { code, signal };
      const tail = this.#stderrTail.trim().split('\n').filter((line) => /error|fail|panic/i.test(line)).slice(-5).join('\n');
      this.#fail(new DevinAcpError(`Devin CLI exited with code ${code}${signal ? ` (signal ${signal})` : ''}${tail ? `\n${tail}` : ''}`));
      this.#settleExit(exit);
    });
    child.stdin.on('error', () => {});
    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      this.#stderrTail = (this.#stderrTail + text).slice(-STDERR_TAIL_CHARS);
      if (this.#forwardStderr) process.stderr.write(text);
    });
    createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => this.#handleLine(line));
  }

  /**
   * Send a JSON-RPC request.
   * @param {string} method
   * @param {object} params
   * @param {{ timeoutMs?: number }} [options] `0` waits until the process exits
   */
  request(method, params = {}, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
    if (this.#failure) return Promise.reject(this.#failure);
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, method, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.#pending.delete(id);
          reject(new DevinAcpError(`Devin did not answer "${method}" within ${Math.round(timeoutMs / 1000)} s`));
        }, timeoutMs);
      }
      this.#pending.set(id, entry);
      this.#write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method, params = {}) {
    this.#write({ jsonrpc: '2.0', method, params });
  }

  /**
   * Close stdin and wait for the agent to exit; kill the tree after `graceMs`.
   * @returns {Promise<{ code: number|null, signal: NodeJS.Signals|null }>}
   */
  async close({ graceMs = DEFAULT_CLOSE_GRACE_MS } = {}) {
    if (this.#exit) return this.#exit;
    if (!this.#child) return { code: null, signal: null };
    const stdin = this.#child.stdin;
    if (stdin && !stdin.destroyed && !stdin.writableEnded) stdin.end();
    const timer = setTimeout(() => this.kill(), Math.max(0, graceMs));
    try {
      return await this.#exited;
    } finally {
      clearTimeout(timer);
    }
  }

  kill() {
    if (this.#child && !this.#exit) killChildTree(this.#child, 'Devin');
  }

  #write(message) {
    const stdin = this.#child?.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return;
    stdin.write(`${JSON.stringify(message)}\n`);
  }

  #handleLine(line) {
    if (!line || !line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;

    const hasId = message.id !== undefined && message.id !== null;
    if (hasId && typeof message.method !== 'string') {
      const entry = this.#pending.get(message.id);
      if (!entry) return;
      this.#pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(new DevinAcpError(describeRpcError(message.error, entry.method), {
          code: message.error.code,
          data: message.error.data,
        }));
      } else {
        entry.resolve(message.result ?? null);
      }
      return;
    }

    if (typeof message.method !== 'string') return;
    if (hasId) {
      this.#answerRequest(message.id, message.method, message.params);
      return;
    }
    try {
      this.#onNotification?.(message.method, message.params ?? {});
    } catch (error) {
      console.error('[WARN][Devin] notification handler failed:', error?.message || error);
    }
  }

  async #answerRequest(id, method, params) {
    try {
      if (!this.#onRequest) throw new DevinAcpError(`Method not supported: ${method}`, { code: METHOD_NOT_FOUND });
      const result = await this.#onRequest(method, params ?? {});
      this.#write({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (error) {
      this.#write({
        jsonrpc: '2.0',
        id,
        error: {
          code: typeof error?.code === 'number' ? error.code : -32603,
          message: error?.message || String(error),
        },
      });
    }
  }

  #fail(error) {
    if (!this.#failure) this.#failure = error;
    for (const entry of this.#pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(this.#failure);
    }
    this.#pending.clear();
  }

  #settleExit(exit) {
    if (this.#exit) return;
    this.#exit = exit;
    this.#resolveExited(exit);
  }
}

/** Protocol handshake shared by every Devin command. */
export async function initializeDevin(client, { timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS } = {}) {
  return client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: {
      // Devin runs its own tools (shell, file edits) inside the workspace; the
      // plugin only answers permission prompts.
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
    },
    clientInfo: { name: 'cc-gui-jetbrains', title: 'CC GUI (JetBrains)', version: '1.0.0' },
  }, { timeoutMs });
}
