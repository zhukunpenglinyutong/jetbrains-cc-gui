/**
 * Answers OMP's `extension_ui_request` frames through the plugin's dialogs.
 *
 * In RPC mode OMP has no dialog of its own. Tool approvals arrive as a `select`
 * titled `Allow tool: <name>` and go to the permission dialog; the `ask` tool
 * and extension prompts go to the question dialog. Both dialogs are reached
 * over the file IPC in permission-ipc.js.
 *
 * From omp 19.1 on the `ask` tool sends its whole HTML form in one `form`
 * request; the dialog asks one question per field (see `handleForm` and
 * html-form.js). Older versions and extension prompts send `select` /
 * `confirm` / `input` / `editor`, one request per answer.
 *
 * There a checkbox group has no request of its own: OMP sends its options as a
 * `select` again and again, one toggle per answer. The plugin shows it as one
 * multi-select question (see `handleCheckboxRound`).
 */

import { handleCheckboxRound, OTHER_OPTION_LABEL, readSelect } from './checkbox-round.js';
import { handleForm } from './form-dialog.js';
import { absolutePath, isPlainFilePath } from './tool-mapping.js';

const APPROVAL_TITLE_PREFIX = 'Allow tool: ';
const ELIDED_TAIL = /\[…(\d+)ch elided…\]$/;
// Title lines OMP adds on its own, ahead of what the tool prints about the call.
const APPROVAL_HEADER_LINE = /^(?:Origin|Reason): /;
// A prompt can reach the bridge just before the start event of its own call
// (OMP writes the prompt directly and the event through its event stream).
const CALL_START_GRACE_MS = 300;
const PRINTED_ARGS_LIMIT = 2000;
const CONFIRM_YES = 'Yes';
const CONFIRM_NO = 'No';

function answerLabels(value) {
  if (Array.isArray(value)) return value.filter((entry) => typeof entry === 'string' && entry.trim() !== '');
  return typeof value === 'string' && value.trim() !== '' ? [value] : [];
}

/**
 * Recognize a tool-approval prompt: `Allow tool: <name>` on the first title
 * line, the tool's own detail lines after it, and an approve and a deny choice.
 *
 * `approve` is the once-only choice. Remembering a decision is the plugin's
 * job (its dialog has "always allow"), so OMP's session-wide and cached
 * choices are never taken.
 *
 * @returns {{ toolName: string, details: string, approve: string, deny: string }|null}
 */
export function parseApprovalRequest(frame) {
  const title = typeof frame?.title === 'string' ? frame.title : '';
  if (frame?.method !== 'select' || !title.startsWith(APPROVAL_TITLE_PREFIX)) return null;
  const options = Array.isArray(frame.options) ? frame.options.filter((option) => typeof option === 'string') : [];
  const approve = options.find((option) => option === 'Approve')
    ?? options.find((option) => option === 'Approve Once');
  const deny = options.find((option) => option === 'Deny')
    ?? options.find((option) => option.startsWith('Deny'));
  if (!approve || !deny) return null;
  const [firstLine, ...rest] = title.split('\n');
  const toolName = firstLine.slice(APPROVAL_TITLE_PREFIX.length).trim();
  return toolName ? { toolName, details: rest.join('\n').trim(), approve, deny } : null;
}

/** Whether `shown`, a value as OMP prints it in an approval prompt, stands for `actual`. */
function showsValue(shown, actual) {
  // The prompt's details are trimmed, which drops trailing whitespace of the last value.
  if (shown === actual || shown === actual.trimEnd()) return true;
  const elided = ELIDED_TAIL.exec(shown);
  if (!elided) return false;
  const head = shown.slice(0, elided.index);
  return actual.length === head.length + Number(elided[1]) && actual.startsWith(head);
}

/**
 * Whether a running call is the one an approval prompt prints. The prompt
 * carries no call id, only the tool's detail lines: the command of a `bash`
 * call, the path and content of a `write`. No other tool prints its call in a
 * form that can be compared, so their calls are never recognized.
 *
 * @param {{ toolName: string, details: string }} approval
 * @param {unknown} args the call's arguments
 */
export function approvalDescribesCall({ toolName, details }, args) {
  if (!args || typeof args !== 'object') return false;
  if (toolName === 'bash') {
    const shown = /(?:^|\n)Command: ([\s\S]*)$/.exec(details)?.[1];
    return typeof args.command === 'string' && shown !== undefined && showsValue(shown, args.command);
  }
  if (toolName === 'write') {
    const shown = /(?:^|\n)Path: ([^\n]*)\nContent:(?:\n([\s\S]*))?$/.exec(details);
    return typeof args.path === 'string' && typeof args.content === 'string' && shown !== null
      && showsValue(shown[1], args.path) && showsValue(shown[2] ?? '', args.content);
  }
  return false;
}

/**
 * What the permission dialog shows for a prompt that prints its call. `Bash`
 * and `Write` take the shapes the plugin already knows (command preview, IDE
 * diff review) once the running call the prompt is about is known; everything
 * else shows OMP's own description of the call.
 */
export function buildPermissionRequest({ toolName, details }, call, { cwd, home } = {}) {
  const args = call?.args && typeof call.args === 'object' ? call.args : {};
  if (toolName === 'bash' && typeof args.command === 'string') {
    return { toolName: 'Bash', inputs: { command: args.command, cwd: typeof args.cwd === 'string' ? args.cwd : cwd } };
  }
  if (toolName === 'write' && typeof args.content === 'string' && isPlainFilePath(args.path)) {
    return {
      toolName: 'Write',
      inputs: { file_path: absolutePath(args.path, cwd, home), content: args.content },
    };
  }
  return { toolName, inputs: { text: details } };
}

/**
 * The text for a prompt that prints nothing about its call (tools without an
 * approval formatter). Nothing ties such a prompt to one call, so the dialog
 * names every call of the tool that is running instead of guessing which.
 *
 * @param {{ toolName: string, details: string }} approval
 * @param {{ args?: unknown }[]} calls the running calls of that tool
 */
export function describeUnidentifiedCall({ toolName, details }, calls) {
  const lines = details ? [details, ''] : [];
  if (calls.length === 0) {
    lines.push(`OMP did not say which ${toolName} call it is asking about, and no ${toolName} call has started yet.`);
    return lines.join('\n');
  }
  lines.push(`OMP did not say which ${toolName} call it is asking about. Running now:`);
  calls.forEach((call, index) => {
    const printed = JSON.stringify(call.args ?? {}) ?? '{}';
    const shown = printed.length > PRINTED_ARGS_LIMIT
      ? `${printed.slice(0, PRINTED_ARGS_LIMIT)}[…${printed.length - PRINTED_ARGS_LIMIT}ch elided…]`
      : printed;
    lines.push(`${index + 1}. ${shown}`);
  });
  return lines.join('\n');
}

async function handleConfirm(frame, ask, reply) {
  const question = [frame.title, frame.message].filter((part) => typeof part === 'string' && part).join('\n');
  const [answer] = await ask(frame, {
    question,
    header: '',
    options: [{ label: CONFIRM_YES, description: '' }, { label: CONFIRM_NO, description: '' }],
    multiSelect: false,
    choiceOnly: true,
  }) ?? [];
  if (answer === CONFIRM_YES || answer === CONFIRM_NO) {
    reply(frame.id, { confirmed: answer === CONFIRM_YES });
  } else {
    reply(frame.id, { cancelled: true });
  }
}

async function handleText(frame, session, { ask, reply, replyChoice }) {
  if (session.pendingOther !== null) {
    const { text } = session.pendingOther;
    session.pendingOther = null;
    replyChoice(frame.id, { value: text });
    return;
  }
  const [answer] = await ask(frame, {
    question: frame.title || '',
    header: '',
    options: [],
    multiSelect: false,
    ...(frame.secret === true ? { isSecret: true } : {}),
  }) ?? [];
  reply(frame.id, answer === undefined ? { cancelled: true } : { value: answer });
}

/**
 * @param {object} options
 * @param {(frame: object) => void} options.respond writes an `extension_ui_response`
 * @param {(toolName: string, inputs: object) => Promise<boolean>} options.requestPermission
 * @param {(input: object) => Promise<object|null>} options.requestAnswers
 * @param {(toolName: string, describes: (args: unknown) => boolean) => object|undefined} [options.claimToolCall]
 *   takes the running call of that tool that `describes` accepts, for a prompt that prints its call
 * @param {(toolName: string) => { args?: unknown }[]} [options.runningToolCalls] every running call of that tool
 * @param {(toolName: string, timeoutMs: number) => Promise<boolean>} [options.waitForToolStart]
 *   resolves true as soon as a call of that tool starts, false once `timeoutMs` have passed
 * @param {string} [options.cwd]
 * @param {(...args: unknown[]) => void} [options.log]
 */
export function createUiBridge({
  respond,
  requestPermission,
  requestAnswers,
  claimToolCall = () => undefined,
  runningToolCalls = () => [],
  waitForToolStart = async () => false,
  cwd,
  log = () => {},
}) {
  // One dialog at a time: the plugin shows a single prompt, and the `ask`
  // tool's follow-up `input` must see the answer to the `select` before it.
  let queue = Promise.resolve();
  // Requests OMP withdrew (timeout, abort). It ignores a late answer, so none is sent.
  const withdrawn = new Set();
  const session = { pendingOther: null, checkbox: null };

  const discardChoice = () => {
    // A discarded checkbox answer must not finish the next identical question.
    session.pendingOther = null;
    session.checkbox = null;
  };

  /** @returns {boolean} false when OMP withdrew the request and the answer was dropped */
  const reply = (id, body) => {
    if (withdrawn.delete(id)) {
      log(`ui request ${id} was withdrawn; the answer is not sent`);
      return false;
    }
    respond({ type: 'extension_ui_response', id, ...body });
    return true;
  };

  // Only the most recent reply can still own a pending checkbox round.
  const replyChoice = (id, body) => {
    const delivered = reply(id, body);
    if (!delivered) discardChoice();
    else if (session.checkbox) session.checkbox.lastReplyId = id;
    return delivered;
  };

  /** Ask one question; resolves the chosen labels / typed text, or null when dismissed. */
  const ask = async (frame, question) => {
    const answers = await requestAnswers({ questions: [{ id: frame.id, ...question }], provider: 'omp' });
    const answer = answers && typeof answers === 'object' ? answers[frame.id] : undefined;
    return answer === undefined || answer === null ? null : answerLabels(answer);
  };

  /**
   * What the permission dialog shows for an approval prompt.
   *
   * A prompt names its tool and, for most tools, prints the call. It carries no
   * call id, and it can arrive a moment before the start event of its own call.
   * So a call that happens to be running is never taken for the one asked about:
   * a `bash` or `write` call is recognized by what the prompt prints, and a
   * prompt that prints nothing lists every running call of its tool.
   */
  const describeApproval = async (approval) => {
    const { toolName, details } = approval;
    const printsCall = details.split('\n').some((line) => line.trim() !== '' && !APPROVAL_HEADER_LINE.test(line));
    if (!printsCall) {
      await waitForToolStart(toolName, CALL_START_GRACE_MS);
      return { toolName, inputs: { text: describeUnidentifiedCall(approval, runningToolCalls(toolName)) } };
    }
    if (toolName !== 'bash' && toolName !== 'write') return { toolName, inputs: { text: details } };

    const describes = (args) => approvalDescribesCall(approval, args);
    const deadline = Date.now() + CALL_START_GRACE_MS;
    let call = claimToolCall(toolName, describes);
    while (!call && await waitForToolStart(toolName, deadline - Date.now())) {
      call = claimToolCall(toolName, describes);
    }
    return buildPermissionRequest(approval, call, { cwd });
  };

  const handleApproval = async (frame, approval) => {
    const request = await describeApproval(approval);
    let allowed = false;
    try {
      allowed = await requestPermission(request.toolName, request.inputs);
    } catch (error) {
      log(`approval for ${approval.toolName} failed: ${error?.message || error}`);
    }
    reply(frame.id, { value: allowed ? approval.approve : approval.deny });
  };

  const handleSelect = async (frame) => {
    const { labels, round } = readSelect(frame, session.checkbox);
    if (round === null) {
      session.checkbox = null;
    } else if (await handleCheckboxRound(frame, round, session, { ask, reply: replyChoice, withdrawn, log })) {
      return;
    }
    const offersOther = labels.includes(OTHER_OPTION_LABEL);
    const details = Array.isArray(frame.optionDetails) ? frame.optionDetails : [];
    // The dialog has its own free-text box, so OMP's "Other" row is not listed twice.
    const options = labels
      .map((label, index) => ({ label, description: details[index]?.description ?? '' }))
      .filter((option) => option.label !== OTHER_OPTION_LABEL);
    const [answer] = await ask(frame, {
      question: frame.title || '',
      header: '',
      options,
      multiSelect: false,
      // A select only accepts its own options: without OMP's "Other" row there is nowhere to send typed text.
      ...(offersOther ? {} : { choiceOnly: true }),
    }) ?? [];
    if (answer === undefined) {
      replyChoice(frame.id, { cancelled: true });
    } else if (labels.includes(answer)) {
      replyChoice(frame.id, { value: answer });
    } else if (offersOther) {
      if (replyChoice(frame.id, { value: OTHER_OPTION_LABEL })) {
        session.pendingOther = { sourceId: frame.id, text: answer };
      }
    } else {
      replyChoice(frame.id, { cancelled: true });
    }
  };

  const textRequest = (frame) => handleText(frame, session, { ask, reply, replyChoice });
  const handlers = {
    select: handleSelect,
    confirm: (frame) => handleConfirm(frame, ask, reply),
    input: textRequest,
    editor: textRequest,
    form: (frame) => handleForm(frame, { requestAnswers, answerLabels, withdrawn, reply, log }),
  };

  return {
    /**
     * @param {object} frame an `extension_ui_request`
     * @returns {Promise<void>} settles once the request needs nothing more (never rejects)
     */
    handle(frame) {
      if (typeof frame?.id !== 'string') return Promise.resolve();
      if (frame.method === 'cancel') {
        const { targetId } = frame;
        if (typeof targetId === 'string') {
          if (session.pendingOther?.sourceId === targetId || session.checkbox?.lastReplyId === targetId) {
            discardChoice();
          } else {
            withdrawn.add(targetId);
          }
        }
        return Promise.resolve();
      }
      // Everything else (notify, setStatus, setWidget, setTitle, ...) expects no answer.
      const handler = handlers[frame.method];
      if (!handler) return Promise.resolve();
      queue = queue.then(async () => {
        const approval = parseApprovalRequest(frame);
        // Withdrawn while it waited its turn: there is nothing left to ask.
        if (withdrawn.delete(frame.id)) {
          // OMP moved on from the question, so what was planned for its next round is void.
          if (handler === textRequest && session.pendingOther) discardChoice();
          if (handler === handleSelect && !approval && readSelect(frame, session.checkbox).round?.continues) {
            discardChoice();
          }
          return;
        }
        try {
          // Typed "Other" text belongs to the request right after its select only.
          if (handler !== textRequest) session.pendingOther = null;
          await (approval ? handleApproval(frame, approval) : handler(frame));
        } catch (error) {
          log(`ui request ${frame.method} failed: ${error?.message || error}`);
          reply(frame.id, { cancelled: true });
        }
      });
      return queue;
    },
  };
}
