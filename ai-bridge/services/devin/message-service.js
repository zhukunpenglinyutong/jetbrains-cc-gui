/**
 * Devin CLI message service.
 *
 * Runs one chat turn over the Agent Client Protocol (`devin acp`) and maps the
 * agent's `session/update` notifications onto the shared bridge marker
 * protocol (same markers as Kimi / OpenCode / OMP).
 *
 * One process per turn:
 *   initialize
 *   session/load { sessionId }  (resume; replayed history is ignored)  |  session/new
 *   session/set_config_option   model / thought_level / mode, when they differ
 *   session/prompt              streams session/update until the stop reason
 *
 * Updates consumed:
 *   agent_message_chunk / agent_thought_chunk  -> [CONTENT_DELTA] / [THINKING_DELTA]
 *   tool_call / tool_call_update               -> tool_use / tool_result [MESSAGE]s
 *   plan                                       -> TodoWrite tool_use (todo panel)
 *   usage_update                               -> [USAGE] (one per model step)
 * Agent requests answered:
 *   session/request_permission                 -> plugin permission / plan dialog
 *
 * Auth comes from `devin auth login` (or WINDSURF_API_KEY).
 */

import { homedir } from 'os';
import { commonCliBinDirs, enrichPathWithBinDirs, resolveDevinCliPath } from '../../utils/cli-path.js';
import {
  beginStream,
  emitJsonStringMarker,
  emitSendError,
  emitSessionId,
  emitToolResultMessage,
  emitToolUseMessage,
  emitUsage,
  endStream,
  isNonEmptySessionId,
} from '../../utils/marker-protocol.js';
import { GROK_IMAGE_ONLY_FALLBACK_TEXT as IMAGE_ONLY_PROMPT } from '../../utils/cli-image-input.js';
import { reformatFileLineReferences } from '../../utils/file-line-references.js';
import { DevinAcpClient, initializeDevin } from './acp-client.js';
import { devinImageBlock } from './attachments.js';
import {
  completedCommandEdits,
  configOptionChoices,
  configOptionValue,
  confirmsModel,
  contentBlockText,
  findConfigOption,
  fusionLeadModel,
  isFusionModel,
  isTerminalStatus,
  mapDevinToolCall,
  mergeToolCall,
  needsPayload,
  normalizeDevinUsage,
  offeredModelValue,
  planEntriesToTodos,
  resolveDevinEffort,
  resolveDevinMode,
  resolveDevinModel,
  toolResultText,
} from './devin-utils.js';

const SHUTDOWN_SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];
// The plugin force-kills this bridge 3 s after asking it to stop; Devin gets
// part of that window to wind the turn down after `session/cancel`.
const CANCEL_GRACE_MS = 1_500;
// `devin acp` exits within ~2 s once stdin closes; the session is already saved.
const CLOSE_GRACE_MS = 5_000;
const STOP_REASON_NOTICES = {
  refusal: 'Devin refused to continue this request.',
  max_tokens: 'Devin stopped: the model hit its output token limit.',
  max_turn_requests: 'Devin stopped: the turn reached its request limit.',
};
const LOAD_TIMEOUT_MS = 180_000;

function logDebug(...args) {
  console.error('[DEBUG][Devin]', ...args);
}

function devinEnv() {
  const env = { ...process.env };
  enrichPathWithBinDirs(env, commonCliBinDirs(process.env.HOME || process.env.USERPROFILE || homedir()));
  return env;
}

export function createDevinClient({ cwd, onNotification, onRequest }) {
  return new DevinAcpClient({
    bin: resolveDevinCliPath(),
    args: ['acp'],
    cwd,
    env: devinEnv(),
    onNotification,
    onRequest,
  });
}

export function isSessionLockedError(error) {
  return /already open in another process|is locked/i.test(String(error?.message || error || ''));
}

function pickOption(options, kinds) {
  if (!Array.isArray(options)) return null;
  for (const kind of kinds) {
    const found = options.find((option) => option?.kind === kind);
    if (found) return found;
  }
  return null;
}

/**
 * The model to select: the requested one, or the lead of the session's Fusion
 * pairing when the plugin keeps Devin's default (a Fusion `agent.model`, or a
 * resumed Fusion session). Fusion is never left on.
 */
function nonFusionModel(configOptions, model) {
  const option = findConfigOption(configOptions, 'model');
  const current = configOptionValue(option);
  const wanted = model || (isFusionModel(current) ? fusionLeadModel(current) : null);
  return wanted ? offeredModelValue(option, wanted) || wanted : null;
}

/**
 * Effort is optional, but never run a turn under a different permission mode
 * or silently keep a previous model when a selection fails.
 */
async function applySessionConfig(client, sessionId, configOptions, { model, effort, mode }) {
  let options = configOptions;
  const target = nonFusionModel(options, model);
  const apply = async (configId, value) => {
    const option = findConfigOption(options, configId);
    if (!value || configOptionValue(option) === value || (configId === 'model' && confirmsModel(options, value))) return;
    if (!option || !configOptionChoices(option).some((choice) => choice.value === value)) {
      if (configId === 'thought_level') return;
      throw new Error(`Devin does not offer ${configId}=${value} for this session.`);
    }
    const result = await client.request('session/set_config_option', { sessionId, configId, value });
    options = result?.configOptions;
    if (!Array.isArray(options) || (configId !== 'model' && configOptionValue(findConfigOption(options, configId)) !== value)) {
      throw new Error(`Devin did not confirm ${configId}=${value}.`);
    }
    if (!confirmsModel(options, target)) {
      throw new Error(`Devin did not confirm model=${target || 'default'}.`);
    }
  };
  await apply('model', target);
  await apply('thought_level', effort);
  await apply('mode', mode);
  if (configOptionValue(findConfigOption(options, 'mode')) !== mode || !confirmsModel(options, target)) {
    throw new Error('Devin did not confirm the requested mode and model.');
  }
  return options;
}

/**
 * Run one prompt against `devin acp` and report what happens through `emit`.
 *
 * @param {object} options
 * @param {(handlers: { onNotification: Function, onRequest: Function }) => object} options.createClient
 * @param {string} options.message
 * @param {object[]} [options.images] ACP image blocks `{ type: 'image', mimeType, data }`
 * @param {string} [options.sessionId] session to resume
 * @param {string} options.cwd
 * @param {string} [options.model]
 * @param {string} [options.reasoningEffort]
 * @param {string} [options.permissionMode]
 * @param {object} options.emit `sessionId`, `contentDelta`, `thinkingDelta`, `toolUse`, `toolResult`, `usage`, `notice`,
 *   `finished` (the turn's output is complete; called before devin is shut down)
 * @param {(toolName: string, input: object, options: { signal?: AbortSignal, cwd: string }) => Promise<boolean>} options.requestPermission
 * @param {(input: object) => Promise<{ approved: boolean }>} [options.requestPlanApproval]
 * @param {AbortSignal} [options.abortSignal]
 * @param {(...args: unknown[]) => void} [options.log]
 * @returns {Promise<{ status: 'completed'|'cancelled', stopReason?: string, sessionId: string }>}
 */
export async function runDevinTurn({
  createClient,
  message,
  images = [],
  sessionId = '',
  cwd,
  model = '',
  reasoningEffort = '',
  permissionMode = '',
  emit,
  requestPermission,
  requestPlanApproval,
  abortSignal,
  log = () => {},
}) {
  if (typeof message !== 'string' || (!message.trim() && !images.length)) {
    throw new Error('A Devin prompt requires text or a valid image.');
  }
  if (sessionId !== '' && !isNonEmptySessionId(sessionId)) {
    throw new Error('Invalid Devin session ID.');
  }
  const calls = new Map();
  let activeSessionId = '';
  let planModes = [];
  let modeSwitch;
  let streaming = false;
  let aborted = false;
  let planSeq = 0;
  const abortWaiters = new Set();
  const untilAborted = () => new Promise((resolve) => {
    if (aborted) {
      resolve('aborted');
      return;
    }
    abortWaiters.add(resolve);
  });

  const showCall = (call) => {
    if (call.shown) return;
    call.shown = true;
    const { name, input } = mapDevinToolCall(call);
    emit.toolUse({ id: call.toolCallId, name, input });
  };

  const finishCall = (call) => {
    showCall(call);
    if (call.finished) return;
    call.finished = true;
    emit.toolResult({
      toolUseId: call.toolCallId,
      content: toolResultText(call),
      isError: call.status === 'failed',
    });
    for (const edit of completedCommandEdits(call)) {
      emit.toolUse(edit);
      emit.toolResult({ toolUseId: edit.id, content: 'Done' });
    }
  };

  const handleToolUpdate = (update) => {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    if (!id) return;
    const previous = calls.get(id);
    const call = mergeToolCall(previous, update);
    call.shown = previous?.shown ?? false;
    call.finished = previous?.finished ?? false;
    calls.set(id, call);
    if (isTerminalStatus(call.status)) {
      finishCall(call);
    } else if (!call.shown && !needsPayload(mapDevinToolCall(call))) {
      showCall(call);
    }
  };

  const handleUpdate = (update) => {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = contentBlockText(update.content);
        if (text) emit.contentDelta(text);
        break;
      }
      case 'agent_thought_chunk': {
        const text = contentBlockText(update.content);
        if (text) emit.thinkingDelta(text);
        break;
      }
      case 'tool_call':
      case 'tool_call_update':
        handleToolUpdate(update);
        break;
      case 'plan': {
        const todos = planEntriesToTodos(update.entries);
        if (todos.length === 0) break;
        planSeq += 1;
        const id = `devin-plan-${activeSessionId || 'new'}-${Date.now()}-${planSeq}`;
        emit.toolUse({ id, name: 'TodoWrite', input: { todos } });
        emit.toolResult({ toolUseId: id, content: 'Todos updated' });
        break;
      }
      case 'usage_update': {
        const usage = normalizeDevinUsage(update);
        if (usage) emit.usage(usage);
        break;
      }
      default:
        break;
    }
  };

  const onNotification = (method, params) => {
    // Updates before the prompt are session/load replays and config echoes.
    if (method !== 'session/update' || !streaming) return;
    if (params?.sessionId && activeSessionId && params.sessionId !== activeSessionId) return;
    if (params?.update && typeof params.update === 'object') handleUpdate(params.update);
  };

  const answerPermission = async (params) => {
    if (aborted || !streaming || (params?.sessionId && params.sessionId !== activeSessionId)) {
      return { outcome: { outcome: 'cancelled' } };
    }
    const options = Array.isArray(params?.options) ? params.options : [];
    const toolCall = params?.toolCall && typeof params.toolCall === 'object' ? params.toolCall : {};
    const id = typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '';
    const known = id ? calls.get(id) : undefined;
    const call = mergeToolCall(known, toolCall);
    if (id && known) {
      call.shown = known.shown;
      call.finished = known.finished;
      calls.set(id, call);
    }
    const { name, input } = mapDevinToolCall(call);
    log('permission request', name, id || '(no id)');

    // The IDE dialog grants or denies one action, not all future requests.
    const allowOption = pickOption(options, ['allow_once']);
    const rejectOption = pickOption(options, ['reject_once']);
    let decision;
    let planTargetMode = null;
    if (name === 'ExitPlanMode') {
      if (!requestPlanApproval || !planModes.length || !allowOption) return { outcome: { outcome: 'cancelled' } };
      decision = requestPlanApproval({ plan: input.plan || call.title || '' }, { devinModes: planModes }).then((result) => {
        if (result?.approved !== true || !planModes.includes(result.targetMode)) return false;
        planTargetMode = resolveDevinMode(result.targetMode);
        return true;
      });
    } else {
      decision = requestPermission(name, input, { signal: abortSignal, cwd });
    }
    const allowed = await Promise.race([decision, untilAborted()]);
    if (aborted || allowed === 'aborted') return { outcome: { outcome: 'cancelled' } };
    const chosen = allowed === true ? allowOption : rejectOption;
    if (!chosen) return { outcome: { outcome: 'cancelled' } };
    // ACP leaves Plan in Code mode on approval. Send the selected mode after
    // the permission reply, not before Devin processes the exit.
    if (planTargetMode) {
      modeSwitch = new Promise(resolve => setImmediate(resolve)).then(async () => {
        if (aborted || !streaming) return;
        const reply = await client.request('session/set_config_option', {
          sessionId: activeSessionId, configId: 'mode', value: planTargetMode,
        });
        if (configOptionValue(findConfigOption(reply?.configOptions, 'mode')) !== planTargetMode) {
          throw new Error(`Devin did not confirm ${planTargetMode} mode after plan approval.`);
        }
      }).catch(error => {
        if (!aborted && streaming) {
          emit.notice?.(error.message);
          client.notify('session/cancel', { sessionId: activeSessionId });
        }
      });
    }
    return { outcome: { outcome: 'selected', optionId: chosen.optionId } };
  };

  const onRequest = async (method, params) => {
    if (method === 'session/request_permission') return answerPermission(params);
    const error = new Error(`Method not supported by CC GUI: ${method}`);
    error.code = -32601;
    throw error;
  };

  const client = createClient({ onNotification, onRequest });
  let cancelTimer = null;
  const onAbort = () => {
    if (aborted) return;
    aborted = true;
    for (const resolve of abortWaiters) resolve('aborted');
    abortWaiters.clear();
    if (streaming && activeSessionId) {
      client.notify('session/cancel', { sessionId: activeSessionId });
      cancelTimer = setTimeout(() => client.kill(), CANCEL_GRACE_MS);
      cancelTimer.unref?.();
    } else {
      client.kill();
    }
  };
  abortSignal?.addEventListener('abort', onAbort, { once: true });

  let stopReason;
  let failed = false;
  try {
    if (abortSignal?.aborted) return { status: 'cancelled', sessionId: activeSessionId };
    client.start();
    const init = await initializeDevin(client);
    if (aborted) return { status: 'cancelled', sessionId: activeSessionId };

    let session = null;
    const resumeId = isNonEmptySessionId(sessionId) ? sessionId.trim() : '';
    if (resumeId) {
      if (init?.agentCapabilities?.loadSession === false) {
        throw new Error('This Devin CLI cannot resume sessions. Start a new chat to continue.');
      }
      try {
        session = await client.request('session/load', { sessionId: resumeId, cwd, mcpServers: [] }, { timeoutMs: LOAD_TIMEOUT_MS });
        activeSessionId = resumeId;
      } catch (error) {
        if (aborted) throw error;
        log('session/load failed:', error?.message || error);
        // A session held by another Devin client (Devin Desktop, a terminal) must
        // not silently continue in a fresh session without its context.
        if (isSessionLockedError(error)) {
          throw new Error(`This Devin session is open in another Devin window or terminal. Close it there and send again. (${error.message})`);
        }
        throw new Error(`Could not resume this Devin session: ${error?.message || error}`);
      }
    } else {
      session = await client.request('session/new', { cwd, mcpServers: [] });
      activeSessionId = typeof session?.sessionId === 'string' ? session.sessionId : '';
      if (!activeSessionId) throw new Error('Devin did not return a session id');
    }
    if (resumeId) emit.sessionId(resumeId);
    if (aborted) return { status: 'cancelled', sessionId: activeSessionId };

    const options = await applySessionConfig(client, activeSessionId, session?.configOptions, {
      model: resolveDevinModel(model),
      effort: resolveDevinEffort(reasoningEffort),
      mode: resolveDevinMode(permissionMode),
    });
    if (aborted) return { status: 'cancelled', sessionId: activeSessionId };
    const choices = configOptionChoices(findConfigOption(options, 'mode'));
    planModes = ['default', 'auto', 'bypassPermissions'].filter(id =>
      choices.some(choice => choice.value === resolveDevinMode(id)));

    const prompt = [{ type: 'text', text: message.trim() ? message : IMAGE_ONLY_PROMPT }, ...images];

    if (!resumeId) emit.sessionId(activeSessionId);
    streaming = true;
    const result = await client.request('session/prompt', { sessionId: activeSessionId, prompt }, { timeoutMs: 0 });
    await modeSwitch;
    stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn';
    log('stopReason', stopReason);
    const notice = STOP_REASON_NOTICES[stopReason];
    if (notice) emit.notice?.(notice);
  } catch (error) {
    failed = !aborted;
    if (failed) throw error;
  } finally {
    streaming = false;
    for (const call of calls.values()) {
      if (!call.shown) showCall(call);
    }
    clearTimeout(cancelTimer);
    abortSignal?.removeEventListener('abort', onAbort);
    // The answer is complete: let the chat settle while devin shuts down.
    if (!failed) emit.finished?.();
    await client.close({ graceMs: aborted ? 0 : CLOSE_GRACE_MS });
  }

  return {
    status: aborted || stopReason === 'cancelled' ? 'cancelled' : 'completed',
    stopReason,
    sessionId: activeSessionId,
  };
}

const markerEmitter = {
  contentDelta: (text) => emitJsonStringMarker('[CONTENT_DELTA]', text),
  thinkingDelta: (text) => emitJsonStringMarker('[THINKING_DELTA]', text),
  toolUse: emitToolUseMessage,
  toolResult: emitToolResultMessage,
  usage: emitUsage,
  notice: (text) => emitJsonStringMarker('[CONTENT_DELTA]', `\n\n> ${text}\n\n`),
};

/**
 * channel-manager `devin send` entry point.
 *
 * @param {object} options
 * @param {string} options.message
 * @param {string} [options.sessionId]
 * @param {string} [options.cwd]
 * @param {string} [options.model]
 * @param {string} [options.reasoningEffort]
 * @param {string} [options.permissionMode]
 * @param {Array} [options.attachments] image attachments (fileName/mediaType/data)
 */
export async function sendMessage({
  message,
  sessionId = '',
  cwd = '',
  model = '',
  reasoningEffort = '',
  permissionMode = '',
  attachments = [],
}) {
  const images = attachments.map(devinImageBlock);
  const invalid = images.findIndex(image => !image);
  if (invalid !== -1) {
    emitSendError(`Invalid or unsupported Devin image (10 MiB max): ${attachments[invalid]?.fileName || 'attachment'}`, 'Devin');
    return;
  }
  beginStream();
  // Imported lazily: the module logs its IPC setup to stderr on load.
  const { requestPermissionFromJava, requestPlanApproval } = await import('../../permission-ipc.js');

  const promptText = reformatFileLineReferences(message);
  const workCwd = cwd && cwd !== 'undefined' && cwd !== 'null' ? cwd : process.cwd();

  let announced = '';
  const announceSession = (id) => {
    if (!id || id === announced) return;
    announced = id;
    emitSessionId(id);
  };
  if (isNonEmptySessionId(sessionId)) announceSession(sessionId.trim());

  logDebug('turn', `session=${sessionId || '(new)'}`, `model=${model || '(default)'}`,
    `effort=${reasoningEffort || '-'}`, `mode=${permissionMode || 'default'}`,
    `promptLen=${promptText.length}`, `images=${images.length}`);

  const stop = new AbortController();
  const onShutdownSignal = () => stop.abort();
  for (const signal of SHUTDOWN_SIGNALS) process.once(signal, onShutdownSignal);

  // Plan approval does not support AbortSignal. A late dialog must not keep the turn alive.
  let openPlans = 0;
  const askPlan = async (input, options) => {
    openPlans += 1;
    try {
      return await requestPlanApproval(input, options);
    } finally {
      openPlans -= 1;
    }
  };

  let streamEnded = false;
  const endStreamOnce = () => {
    if (streamEnded) return;
    streamEnded = true;
    endStream();
  };

  try {
    await runDevinTurn({
      createClient: (handlers) => createDevinClient({ cwd: workCwd, ...handlers }),
      message: promptText,
      images,
      sessionId,
      cwd: workCwd,
      model,
      reasoningEffort,
      permissionMode,
      emit: { ...markerEmitter, sessionId: announceSession, finished: endStreamOnce },
      requestPermission: requestPermissionFromJava,
      requestPlanApproval: askPlan,
      abortSignal: stop.signal,
      log: logDebug,
    });
  } catch (error) {
    emitSendError(error?.message || String(error), 'Devin');
  } finally {
    for (const signal of SHUTDOWN_SIGNALS) process.off(signal, onShutdownSignal);
    // Let the IPC poll observe cancellation and remove its pending request files.
    stop.abort();
    endStreamOnce();
  }

  if (openPlans > 0) {
    process.stdout.write('', () => process.exit(process.exitCode ?? 0));
  }
}
