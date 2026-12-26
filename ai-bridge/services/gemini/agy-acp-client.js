/**
 * Antigravity CLI (`agy acp`) JSON-RPC 2.0 ACP client over stdio.
 *
 * Protocol (live-verified against agy 1.5.24):
 *   spawn: `agy acp [--sandbox | --dangerously-skip-permissions]`
 *   handshake: `initialize` (protocolVersion: 1)
 *   session: `session/load` (resume) or `session/new` (fresh)
 *   control: `session/set_mode`, `session/set_model`, `session/cancel`, `session/close`
 *   turn: `session/prompt` -> streaming `session/update` notifications +
 *         bidirectional `session/request_permission` server requests -> result
 *
 * Notice on `session/load`: agy replays prior turns as `session/update`
 * notifications BEFORE resolving the `session/load` RPC. `ensureSession()`
 * drops notifications while a load or resume request is pending.
 */

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { homedir } from 'node:os';
import {
  commonCliBinDirs,
  enrichPathWithBinDirs,
  resolveCliSpawn,
  resolveGeminiCliPath,
} from '../../utils/cli-path.js';
import { killChildTree } from '../../utils/cli-spawn.js';
import { normalizeSessionId } from '../../utils/marker-protocol.js';
import { requestPermissionFromJava } from '../../permission-ipc.js';
import {
  GROK_MAX_IMAGE_BYTES,
  estimateBase64DecodedBytes,
  parseAttachmentData,
  resolveImageMimeType,
} from '../../utils/cli-image-input.js';
import { applyAgyNoAutoUpdate } from './agy-env.js';

const DEFAULT_RPC_TIMEOUT_MS = 60_000;
const DEFAULT_INIT_TIMEOUT_MS = 30_000;
const DEFAULT_CLOSE_TIMEOUT_MS = 3_000;
const MAX_STDERR_TAIL_CHARS = 8_000;

/**
 * Maps unified plugin permission modes + independent sandbox toggle to
 * `agy acp` spawn posture and ACP modeId.
 *
 * - `bypassPermissions` requires `--dangerously-skip-permissions` at spawn time
 *   and skips `session/set_mode` (passing `acpModeId: null`) so a resumed bypass
 *   process is never downgraded back to `default`.
 * - `sandbox` is orthogonal to the permission mode and adds `--sandbox` at spawn time
 *   (legacy `permissionMode === 'sandbox'` is still accepted as `default` + `sandbox: true`).
 * - `default` / `plan` / `acceptEdits` / `auto` share the same spawn posture
 *   (with or without `--sandbox`) and switch live via `session/set_mode` with zero restart.
 *
 * @param {unknown} permissionMode
 * @param {{ sandbox?: boolean }} [options]
 * @returns {{ posture: 'standard'|'sandbox'|'bypass'|'bypass+sandbox', spawnArgs: string[], acpModeId: string|null }}
 */
export function resolveAgyAcpModeSpec(permissionMode, { sandbox = false } = {}) {
  const normalized = typeof permissionMode === 'string' ? permissionMode.trim().toLowerCase() : '';
  const effectiveSandbox = Boolean(sandbox) || normalized === 'sandbox';
  let acpModeId;

  switch (normalized) {
    case 'plan':
      acpModeId = 'plan';
      break;
    case 'acceptedits':
    case 'accept-edits':
    case 'accept_edits':
      acpModeId = 'accept-edits';
      break;
    case 'auto':
      acpModeId = 'auto';
      break;
    case 'bypasspermissions':
    case 'bypass':
    case 'yolo':
    case 'full-auto':
      acpModeId = null;
      break;
    default:
      acpModeId = 'default';
      break;
  }

  const bypass = acpModeId === null;
  const spawnArgs = [];
  if (bypass) spawnArgs.push('--dangerously-skip-permissions');
  if (effectiveSandbox) spawnArgs.push('--sandbox');

  const posture = bypass
    ? (effectiveSandbox ? 'bypass+sandbox' : 'bypass')
    : (effectiveSandbox ? 'sandbox' : 'standard');

  return { posture, spawnArgs, acpModeId };
}

export function isBypassMode(permissionMode) {
  return resolveAgyAcpModeSpec(permissionMode).acpModeId === null;
}

/**
 * Extract tool identity and dialog-friendly inputs from an ACP
 * `session/request_permission` payload.
 *
 * `agy acp` emits native Go-style tool names (`run_command`, `edit_file`,
 * `write_file`, `read_file`) and PascalCase args (`CommandLine`, `Path`,
 * `Target`, `Replacement`, `Content`). We preserve native fields while also
 * surfacing canonical keys (`command`, `file_path`, `old_string`, `new_string`,
 * `content`) and dialog tool names (`Bash`, `Edit`, `Write`, `Read`) so
 * `PermissionDialog.tsx` and `PermissionDecisionStore` display them cleanly.
 *
 * @param {object} params
 */
export function extractAgyPermissionInfo(params = {}) {
  const toolCall = params.toolCall || params.tool_call || params.tool || {};
  const rawInput =
    toolCall.rawInput ||
    toolCall.raw_input ||
    toolCall.args ||
    toolCall.input ||
    params.input ||
    {};
  const nativeName = String(
    toolCall.name || toolCall.toolName || params.toolName || params.name || '',
  ).trim();
  const title = String(toolCall.title || params.title || '').trim();
  const kind = String(toolCall.kind || params.kind || '').trim().toLowerCase();
  const toolCallId = String(
    toolCall.toolCallId || toolCall.tool_call_id || params.toolCallId || params.tool_call_id || '',
  ).trim();

  const inputs =
    rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? { ...rawInput }
      : rawInput != null && rawInput !== ''
        ? { value: rawInput }
        : {};

  // Surface canonical keys expected by PermissionDialog.tsx & PermissionDecisionStore
  const command =
    inputs.command ||
    inputs.CommandLine ||
    inputs.cmd ||
    (kind === 'execute' && title ? title : '');
  if (command && !inputs.command) {
    inputs.command = String(command);
  }

  const filePath =
    inputs.file_path ||
    inputs.path ||
    inputs.Path ||
    inputs.TargetFile ||
    inputs.AbsolutePath ||
    inputs.DirectoryPath ||
    '';
  if (filePath && !inputs.file_path) {
    inputs.file_path = String(filePath);
  }
  if (inputs.Cwd && !inputs.cwd) {
    inputs.cwd = String(inputs.Cwd);
  }
  if (inputs.Target != null && inputs.old_string == null) {
    inputs.old_string = String(inputs.Target);
  }
  if (inputs.Replacement != null && inputs.new_string == null) {
    inputs.new_string = String(inputs.Replacement);
  }
  if (typeof inputs.AllowMultiple === 'boolean') {
    inputs.replace_all = inputs.AllowMultiple;
  }
  if (typeof inputs.Append === 'boolean') {
    inputs.append = inputs.Append;
  }
  if (inputs.Content != null && inputs.content == null) {
    inputs.content = String(inputs.Content);
  }
  if (inputs.CodeContent != null && inputs.content == null) {
    inputs.content = String(inputs.CodeContent);
  }

  // Map native tool name onto dialog-recognized categories for clear UI labels
  const lower = nativeName.toLowerCase();
  let dialogToolName = nativeName || title || 'Tool';
  if (
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'shell' ||
    kind === 'execute'
  ) {
    dialogToolName = 'Bash';
  } else if (
    lower === 'edit_file' ||
    lower === 'replace_file_content' ||
    lower === 'multi_replace_file_content'
  ) {
    dialogToolName = 'Edit';
  } else if (lower === 'write_file' || lower === 'write_to_file') {
    dialogToolName = 'Write';
  } else if (lower === 'read_file' || lower === 'view_file') {
    dialogToolName = 'Read';
  }

  inputs._acp = {
    toolCallId,
    nativeName,
    kind,
    title,
    sessionId: params.sessionId || params.session_id || '',
  };

  return {
    toolName: dialogToolName,
    nativeName: nativeName || dialogToolName,
    toolCallId,
    kind,
    title,
    inputs,
    options: Array.isArray(params.options) ? params.options : [],
  };
}

function pickOptionId(options, kinds) {
  for (const option of options) {
    const id = option?.optionId || option?.option_id;
    if (typeof id !== 'string' || !id.trim()) continue;
    // ACP option IDs are opaque. Only use the ID as a legacy fallback when kind is absent.
    const kind = String(option.kind ?? id).toLowerCase().replace(/-/g, '_');
    if (kinds.includes(kind)) return id;
  }
  return null;
}

/**
 * Resolve an ACP `session/request_permission` request via the Java permission
 * dialog IPC (bypass mode allows without asking).
 *
 * @param {object} params ACP `session/request_permission` params
 * @param {string} permissionMode Current unified permission mode
 * @param {{ requestPermission?: (toolName: string, inputs: object) => Promise<boolean> }} [opts]
 * @returns {Promise<{ allowed: boolean, optionId: string|null, response: object, toolName: string, nativeName: string, toolCallId: string, source: string }>}
 */
export async function resolveAgyPermissionDecision(
  params,
  permissionMode,
  { requestPermission = null } = {},
) {
  const info = extractAgyPermissionInfo(params || {});
  const { toolName, nativeName, toolCallId, inputs, options } = info;

  // Java owns remembered approvals and bypass can end mid-session. Never grant
  // persistent ACP permissions on the strength of a boolean decision.
  const allowId = pickOptionId(options, ['allow_once']);
  const bypass = isBypassMode(permissionMode);
  let allowed = Boolean(allowId && bypass);
  if (allowId && !bypass) {
    const askUser = typeof requestPermission === 'function' ? requestPermission : requestPermissionFromJava;
    try {
      allowed = await askUser(toolName, inputs) === true;
    } catch {
      allowed = false;
    }
  }

  const optionId = allowed ? allowId : pickOptionId(options, ['reject_once', 'deny', 'reject', 'cancel']);
  return {
    allowed,
    optionId,
    toolName,
    nativeName,
    toolCallId,
    source: bypass ? 'bypass' : 'user',
    response: optionId
      ? { outcome: { outcome: 'selected', optionId } }
      : { outcome: { outcome: 'cancelled' } },
  };
}

/**
 * Build ACP `session/prompt` content blocks from user text + attachments.
 *
 * `agy acp` advertises `promptCapabilities.image: true`, so valid base64 image
 * attachments ride as native ACP image blocks `{ type: 'image', data, mimeType }`.
 * Path-only attachments fall back to `[Image #N: path]` text references.
 *
 * @param {string} promptText
 * @param {Array<object>} [attachments]
 * @returns {Array<object>}
 */
export function buildAgyPromptBlocks(promptText, attachments = []) {
  const blocks = [];
  const pathRefs = [];

  if (Array.isArray(attachments)) {
    for (const att of attachments) {
      if (!att || typeof att !== 'object') continue;
      if (typeof att.path === 'string' && att.path.trim()) {
        pathRefs.push(att.path.trim());
        continue;
      }
      const hint = typeof att.mediaType === 'string'
        ? att.mediaType
        : (typeof att.mimeType === 'string' ? att.mimeType : '');
      const parsed = parseAttachmentData(att.data);
      const mimeType = resolveImageMimeType(hint, parsed?.mimeType);
      if (!mimeType || !parsed) continue;
      if (estimateBase64DecodedBytes(parsed.base64) > GROK_MAX_IMAGE_BYTES) continue;
      const decoded = Buffer.from(parsed.base64, 'base64');
      if (!decoded.length || decoded.length > GROK_MAX_IMAGE_BYTES) continue;
      blocks.push({
        type: 'image',
        data: parsed.base64,
        mimeType,
      });
    }
  }

  let text = String(promptText ?? '');
  if (pathRefs.length > 0) {
    const suffix = pathRefs.map((p, idx) => `[Image #${idx + 1}: ${p}]`).join('\n');
    text = text ? `${text}\n\n${suffix}` : suffix;
  }
  if (text || blocks.length === 0) {
    blocks.unshift({ type: 'text', text });
  }
  return blocks;
}

/**
 * Map `agy acp` camelCase usage object onto the plugin's canonical `[USAGE]` shape.
 *
 * @param {unknown} usage
 * @returns {Record<string, number>|null}
 */
export function mapAgyAcpUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
  const input = num(usage.inputTokens ?? usage.input_tokens);
  const output = num(usage.outputTokens ?? usage.output_tokens);
  const cacheRead = num(usage.cachedReadTokens ?? usage.cache_read_input_tokens ?? usage.cache_read_tokens);
  const cacheCreate = num(usage.cachedWriteTokens ?? usage.cache_creation_input_tokens);
  const thinking = num(usage.thoughtTokens ?? usage.thinking_tokens);

  const mapped = {};
  if (input !== undefined) mapped.input_tokens = input;
  if (output !== undefined) mapped.output_tokens = output;
  if (cacheCreate !== undefined) mapped.cache_creation_input_tokens = cacheCreate;
  if (cacheRead !== undefined) mapped.cache_read_input_tokens = cacheRead;
  if (thinking !== undefined) mapped.thinking_tokens = thinking;

  const hasDisplayable =
    (input !== undefined && input > 0) ||
    (output !== undefined && output > 0) ||
    (cacheCreate !== undefined && cacheCreate > 0) ||
    (cacheRead !== undefined && cacheRead > 0);
  return hasDisplayable ? mapped : null;
}

/**
 * Bidirectional JSON-RPC 2.0 client over `agy acp` stdio.
 */
export class AgyAcpClient {
  /**
   * @param {object} [opts]
   * @param {string} [opts.bin] Path to `agy` binary (defaults to `resolveGeminiCliPath()`)
   * @param {string[]} [opts.extraArgs] Extra CLI flags appended after `acp` (e.g. `['--sandbox']`)
   * @param {string} [opts.cwd] Working directory
   * @param {NodeJS.ProcessEnv} [opts.env] Child environment
   * @param {(method: string, params: object) => void} [opts.onNotification]
   * @param {(method: string, params: object, id: string|number, client: AgyAcpClient) => Promise<boolean>} [opts.onServerRequest]
   * @param {(text: string) => void} [opts.onStderr]
   * @param {(info: { code: number|null, signal: string|null, stderrTail: string }) => void} [opts.onExit]
   * @param {(file: string, args: string[], options: object) => import('node:child_process').ChildProcess} [opts.spawnFn] Test seam
   */
  constructor({
    bin = '',
    extraArgs = [],
    cwd = process.cwd(),
    env = undefined,
    onNotification = null,
    onServerRequest = null,
    onStderr = null,
    onExit = null,
    spawnFn = null,
  } = {}) {
    this.bin = bin || resolveGeminiCliPath();
    this.extraArgs = Array.isArray(extraArgs) ? [...extraArgs] : [];
    this.cwd = cwd || process.cwd();
    const childEnv = applyAgyNoAutoUpdate(env || process.env);
    const home = childEnv.HOME || childEnv.USERPROFILE || homedir();
    enrichPathWithBinDirs(childEnv, commonCliBinDirs(home));
    this.env = childEnv;

    this.onNotification = onNotification;
    this.onServerRequest = onServerRequest;
    this.onStderr = onStderr;
    this.onExit = onExit;
    this.spawnFn = spawnFn;

    this.child = null;
    this.rl = null;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, method }
    this.closed = false;
    this.closePromise = null;
    this.unhealthy = false;
    this.stderrTail = '';
    this.initialized = false;
    this.initResult = null;
    this.activeSessionId = '';
    this.currentModelId = '';
    this.currentModeId = '';
    this.modeChangeQueue = Promise.resolve();
    this.availableModels = [];
    this.availableModes = [];
    this.pendingPermissionCount = 0;
    this._suppressNotifications = false;
    this._activityListeners = new Set();
  }

  get alive() {
    return (
      !this.closed &&
      !this.unhealthy &&
      Boolean(this.child && this.child.exitCode === null && this.child.signalCode === null)
    );
  }

  // The RPC leaves pending synchronously, before the awaiting turn resumes.
  // More stdout lines can arrive in that same batch.
  get hasPendingPrompt() {
    return [...this.pending.values()].some(entry => entry.method === 'session/prompt');
  }

  addActivityListener(fn) {
    if (typeof fn === 'function') this._activityListeners.add(fn);
    return () => this._activityListeners.delete(fn);
  }

  _bumpActivity() {
    for (const fn of this._activityListeners) {
      try {
        fn();
      } catch {
        // ignore listener errors
      }
    }
  }

  start() {
    if (this.child) return;
    const args = ['acp', ...this.extraArgs];
    const spawnOptions = {
      cwd: this.cwd,
      env: this.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    };

    if (typeof this.spawnFn === 'function') {
      this.child = this.spawnFn(this.bin, args, spawnOptions);
    } else {
      const invocation = resolveCliSpawn(this.bin, args, spawnOptions);
      this.child = spawn(invocation.file, invocation.args, invocation.options);
    }

    this.child.stdin?.on('error', () => {
      // Child exited early; close/exit handlers settle pending RPCs.
    });

    this.child.stderr?.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_TAIL_CHARS);
      this._bumpActivity();
      if (typeof this.onStderr === 'function') {
        try {
          this.onStderr(text);
        } catch {
          // ignore callback errors
        }
      }
    });

    this.rl = readline.createInterface({
      input: this.child.stdout,
      crlfDelay: Infinity,
    });

    this.rl.on('line', (line) => {
      this._handleStdoutLine(line);
    });

    this.child.on('error', (err) => {
      this.unhealthy = true;
      this._rejectAllPending(
        new Error(`Failed to spawn Antigravity CLI (${this.bin} acp): ${err?.message || err}`),
      );
    });

    this.child.on('close', (code, signal) => {
      this.closed = true;
      const tail = this.stderrTail.trim().slice(-600);
      const detail = tail ? `: ${tail}` : '';
      this._rejectAllPending(
        new Error(`Antigravity ACP server exited (code=${code}, signal=${signal})${detail}`),
      );
      if (typeof this.onExit === 'function') {
        try {
          this.onExit({ code, signal, stderrTail: this.stderrTail });
        } catch {
          // ignore
        }
      }
    });
  }

  _rejectAllPending(error) {
    for (const [, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
  }

  _writeJson(payload) {
    if (!this.child || !this.child.stdin || this.child.stdin.destroyed || this.closed) {
      throw new Error('Antigravity ACP client stdin is closed');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  /**
   * Send a JSON-RPC 2.0 request and await its response.
   *
   * @param {string} method
   * @param {object} [params]
   * @param {number} [timeoutMs] 0 disables fixed timeout (caller manages silence watchdog)
   */
  request(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    if (this.closed) {
      return Promise.reject(new Error(`Antigravity ACP client is closed (request: ${method})`));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      let timer = null;
      if (typeof timeoutMs === 'number' && timeoutMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          this.unhealthy = true;
          reject(new Error(`Antigravity ACP request timed out after ${timeoutMs}ms: ${method}`));
        }, timeoutMs);
        timer.unref?.();
      }
      this.pending.set(id, { resolve, reject, timer, method });
      try {
        this._writeJson({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Send a JSON-RPC 2.0 notification (no id, no response expected). */
  notify(method, params = {}) {
    if (this.closed) return;
    try {
      this._writeJson({ jsonrpc: '2.0', method, params });
    } catch {
      // best effort
    }
  }

  /** Reply to a server-initiated JSON-RPC request. */
  respond(id, result) {
    if (this.closed) return;
    try {
      this._writeJson({ jsonrpc: '2.0', id, result });
    } catch {
      // best effort
    }
  }

  /** Reply with a JSON-RPC error to an unsupported server-initiated request. */
  respondError(id, code, message) {
    if (this.closed) return;
    try {
      this._writeJson({ jsonrpc: '2.0', id, error: { code, message } });
    } catch {
      // best effort
    }
  }

  _handleStdoutLine(line) {
    const trimmed = String(line || '').trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      console.error('[gemini-acp] unparseable stdout line:', trimmed.slice(0, 300));
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    this._bumpActivity();

    // 1. Server-initiated request: has both `id` and `method`
    if (msg.id !== undefined && msg.id !== null && typeof msg.method === 'string') {
      this._dispatchServerRequest(msg);
      return;
    }

    // 2. Response to one of our outgoing requests: has `id` and no `method`
    if (msg.id !== undefined && msg.id !== null && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(
          msg.error.message || `ACP error ${msg.error.code ?? 'unknown'} on ${entry.method}`,
        );
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 3. Server notification: has `method` and no `id`
    if (typeof msg.method === 'string') {
      this._trackSessionStateFromNotification(msg.method, msg.params);
      if (this._suppressNotifications) return;
      if (typeof this.onNotification === 'function') {
        try {
          this.onNotification(msg.method, msg.params);
        } catch (err) {
          console.error('[gemini-acp] notification handler error:', err?.message || err);
        }
      }
    }
  }

  _trackSessionStateFromNotification(method, params) {
    if (method !== 'session/update' || !params || typeof params !== 'object') return;
    // A delayed mode notification from a previous session must not suppress
    // the active session's next session/set_mode request.
    if (!this.activeSessionId || params.sessionId !== this.activeSessionId) return;
    const update = params.update;
    if (!update || typeof update !== 'object') return;
    if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
      this.currentModeId = update.currentModeId;
    }
  }

  async _dispatchServerRequest(msg) {
    const { id, method, params } = msg;
    const isPerm = method === 'session/request_permission' || method === 'request_permission';
    if (isPerm) this.pendingPermissionCount += 1;
    try {
      if (typeof this.onServerRequest === 'function') {
        const handled = await this.onServerRequest(method, params || {}, id, this);
        if (handled) return;
      }
      this.respondError(id, -32601, `Method not implemented by client: ${method}`);
    } catch (err) {
      this.respondError(id, -32603, err?.message || 'Internal client handler error');
    } finally {
      if (isPerm) this.pendingPermissionCount = Math.max(0, this.pendingPermissionCount - 1);
      this._bumpActivity();
    }
  }

  /**
   * Perform ACP `initialize` handshake once.
   * Deliberately leaves `clientCapabilities` empty so `agy acp` runs its own
   * native sandboxed filesystem and terminal tools while still requesting user
   * approval via `session/request_permission`.
   */
  async initialize(timeoutMs = DEFAULT_INIT_TIMEOUT_MS) {
    if (this.initialized) return this.initResult;
    this.start();
    const res = await this.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: {
          name: 'codemoss-jetbrains',
          version: '1.0.0',
        },
      },
      timeoutMs,
    );
    if (res?.protocolVersion !== 1) {
      throw new Error('Antigravity CLI did not negotiate ACP protocol version 1');
    }
    this.initialized = true;
    this.initResult = res;
    return res;
  }

  _applySessionMetadata(res, fallbackSessionId = '') {
    // Replace the whole binding. Omitted metadata says nothing about the
    // new session, even if the previous session used the requested model.
    const { sessionId, models, modes } = res ?? {};
    this.activeSessionId = sessionId == null ? fallbackSessionId : normalizeSessionId(sessionId);
    this.currentModelId = typeof models?.currentModelId === 'string' ? models.currentModelId : '';
    this.currentModeId = typeof modes?.currentModeId === 'string' ? modes.currentModeId : '';
    this.availableModels = Array.isArray(models?.availableModels) ? models.availableModels : [];
    this.availableModes = Array.isArray(modes?.availableModes) ? modes.availableModes : [];
  }

  /**
   * Ensure a session is active on this ACP server.
   *
   * - If `sessionId` matches the already-active session, reuses it immediately.
   * - If a different `sessionId` is given, reconnects via `session/resume` or
   *   `session/load`, suppressing history replay during the request.
   * - If `sessionId` is empty, creates a fresh session via `session/new`.
   */
  async ensureSession({ sessionId = '', cwd = '', timeoutMs = DEFAULT_RPC_TIMEOUT_MS } = {}) {
    const wantedId = normalizeSessionId(sessionId);
    if (sessionId && !wantedId) throw new Error('Invalid ACP sessionId');
    const initialization = await this.initialize();
    const targetCwd = cwd || this.cwd;

    if (wantedId && this.activeSessionId === wantedId) {
      return { sessionId: this.activeSessionId, resumed: true, created: false };
    }

    if (wantedId) {
      const capabilities = initialization?.agentCapabilities;
      const method = capabilities?.sessionCapabilities?.resume
        ? 'session/resume'
        : capabilities?.loadSession ? 'session/load' : null;
      if (!method) {
        throw new Error('This Antigravity ACP server cannot resume an existing session');
      }
      this._suppressNotifications = true;
      try {
        const loaded = await this.request(
          method,
          { sessionId: wantedId, cwd: targetCwd, mcpServers: [] },
          timeoutMs,
        );
        // A successful load/resume can legally return an empty result.
        this._applySessionMetadata(loaded, wantedId);
        if (!this.activeSessionId) throw new Error('Invalid ACP resume sessionId');
        return { sessionId: this.activeSessionId, resumed: true, created: false };
      } finally {
        this._suppressNotifications = false;
      }
    }

    const created = await this.request(
      'session/new',
      { cwd: targetCwd, mcpServers: [] },
      timeoutMs,
    );
    this._applySessionMetadata(created);
    if (!this.activeSessionId) {
      throw new Error('Antigravity ACP session/new did not return a sessionId');
    }
    return { sessionId: this.activeSessionId, resumed: false, created: true };
  }

  /**
   * Serializes mode changes for this client. Deduplicating before the previous
   * RPC settles would compare against a mode that may be about to change.
   */
  async setMode(modeId, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const sessionId = this.activeSessionId;
    if (!sessionId || !modeId) return;
    const change = this.modeChangeQueue.then(async () => {
      if (this.activeSessionId !== sessionId) {
        throw new Error('Antigravity ACP session changed before the permission mode could be set');
      }
      if (this.currentModeId === modeId) return;
      try {
        await this.request('session/set_mode', { sessionId, modeId }, timeoutMs);
      } catch (err) {
        // A timed-out RPC may have changed the server despite the missing reply.
        if (this.activeSessionId === sessionId) this.currentModeId = '';
        throw err;
      }
      if (this.activeSessionId !== sessionId) {
        throw new Error('Antigravity ACP session changed while setting its permission mode');
      }
      this.currentModeId = modeId;
    });
    // Let the caller observe a rejection and allow subsequent selections to run.
    this.modeChangeQueue = change.catch(() => {});
    return change;
  }

  async setModel(modelId, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const sessionId = this.activeSessionId;
    if (!sessionId || !modelId) return;
    if (this.currentModelId === modelId) return;
    await this.request(
      'session/set_model',
      { sessionId, modelId },
      timeoutMs,
    );
    if (this.activeSessionId === sessionId) this.currentModelId = modelId;
  }

  /**
   * Send a user turn via `session/prompt`.
   * Timeout is intentionally 0 here; callers apply an activity-resetting
   * silence watchdog that pauses while a permission dialog is awaiting input.
   */
  async prompt(promptBlocks) {
    if (!this.activeSessionId) {
      throw new Error('Cannot send prompt without an active ACP session');
    }
    return this.request(
      'session/prompt',
      {
        sessionId: this.activeSessionId,
        prompt: Array.isArray(promptBlocks) ? promptBlocks : [{ type: 'text', text: String(promptBlocks ?? '') }],
      },
      0,
    );
  }

  /** Cancel the active in-flight turn on the ACP server (non-blocking). */
  cancel() {
    if (!this.activeSessionId || this.closed) return;
    this.notify('session/cancel', { sessionId: this.activeSessionId });
  }

  /** Gracefully close the session and terminate the `agy acp` process tree. */
  close({ graceful = true } = {}) {
    this.closePromise ??= this._close(graceful);
    return this.closePromise;
  }

  async _close(graceful) {
    if (this.closed) return;
    const child = this.child;
    const sid = this.activeSessionId;

    if (graceful && sid && this.alive && this.initResult?.agentCapabilities?.sessionCapabilities?.close) {
      try {
        await this.request('session/close', { sessionId: sid }, 1500);
      } catch {
        // best effort
      }
    }

    this.closed = true;
    this._rejectAllPending(new Error('Antigravity ACP client closed'));

    try {
      this.rl?.close();
    } catch {
      // ignore
    }
    try {
      child?.stdin?.end();
    } catch {
      // ignore
    }

    if (child && child.exitCode === null && child.signalCode === null) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          killChildTree(child, 'gemini-acp');
          done();
        }, DEFAULT_CLOSE_TIMEOUT_MS);
        timer.unref?.();
        child.once('close', done);
        killChildTree(child, 'gemini-acp');
      });
    }
  }
}
