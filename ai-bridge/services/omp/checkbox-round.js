// The `ask` tool appends this row to choice questions and follows it with an `input` request.
export const OTHER_OPTION_LABEL = 'Other (type your own)';
// A checkbox round: the title leads with the number of answers once there is
// one, and a row (`<success symbol> Done selecting`) ends the question.
const SELECTED_COUNT_PREFIX = /^\((\d+) selected\) /;
const DONE_OPTION = /(?:^|\s)Done selecting(?: \(\d+\))?$/;

/**
 * Read a `select` as one round of a checkbox question.
 *
 * A group that has no answer yet can come without the count and without the
 * "Done" row (omp 18.12 always, later versions when the group must be answered).
 * Such a round is only recognized as the continuation of the question `current`
 * is working through.
 *
 * @param {string} title
 * @param {string[]} options
 * @param {{ question: string, labels: string[] }|null} current
 * @returns {{
 *   question: string, count: number, labels: string[],
 *   other: string|null, done: string|null, continues: boolean,
 * }|null} `count` is how many answers OMP holds; `other` and `done` are the
 *   rows for typed text and for ending the question, when OMP offers them
 */
function parseCheckboxRound(title, options, current) {
  const counted = SELECTED_COUNT_PREFIX.exec(title);
  // The closing rows follow the labels, each at most once: "Other" then "Done"
  // (omp 18.18) or "Done" then "Other" (omp 18.12). Only the tail is read, so an
  // option that merely ends in the same words is still an option.
  let done = null;
  let other = null;
  let end = options.length;
  while (end > 0) {
    const option = options[end - 1];
    if (other === null && option === OTHER_OPTION_LABEL) other = option;
    else if (done === null && DONE_OPTION.test(option)) done = option;
    else break;
    end -= 1;
  }
  const labels = options.slice(0, end);
  const question = counted ? title.slice(counted[0].length) : title;
  const continues = current !== null && current.question === question
    && current.labels.length === labels.length
    && current.labels.every((label, index) => label === labels[index]);
  if (labels.length === 0 || (!counted && done === null && !continues)) return null;
  return { question, count: counted ? Number(counted[1]) : 0, labels, other, done, continues };
}

export function readSelect(frame, current) {
  const labels = Array.isArray(frame.options) ? frame.options.filter((option) => typeof option === 'string') : [];
  const round = parseCheckboxRound(typeof frame.title === 'string' ? frame.title : '', labels, current);
  return { labels, round };
}

function createState(round) {
  return {
    question: round.question,
    labels: round.labels,
    phase: 'discover',
    // Labels OMP holds checked while the question is at rest.
    checked: new Set(),
    // Labels whose state is not known yet. With no answer held, none is checked.
    unknown: round.count > 0 ? [...round.labels] : [],
    // How many answers OMP held when the question arrived.
    initialCount: round.count,
    // OMP holds typed text for "Other".
    otherSet: false,
    probe: null,
    steps: [],
    required: false,
    autoReplies: 0,
    plain: false,
  };
}

/** Return true after a probe reply, false for a plain select, or null when ready to ask. */
function discover(state, round, answer, showPlainly) {
  if (state.probe) {
    const { label, before, restoring } = state.probe;
    const moved = round.count - before;
    // A toggle moves the count by one, and toggling back returns it.
    if (restoring ? moved !== 0 : Math.abs(moved) !== 1) return showPlainly('does not count toggles');
    if (restoring) {
      state.probe = null;
    } else {
      // The count fell: the label was checked.
      if (moved === -1) state.checked.add(label);
      state.unknown.shift();
      state.probe = { label, before, restoring: true };
      answer(label);
      return true;
    }
  }
  if (state.unknown.length > 0 && state.checked.size < state.initialCount) {
    state.probe = { label: state.unknown[0], before: round.count, restoring: false };
    answer(state.unknown[0]);
    return true;
  }
  state.unknown = [];
  // An answer that no label accounts for is text typed into "Other".
  state.otherSet = state.initialCount > state.checked.size;
  state.phase = 'ask';
  return null;
}

function planReplay(state, round, answered, log) {
  const wanted = new Set(answered.filter((entry) => state.labels.includes(entry)));
  const typed = answered.findLast((entry) => !state.labels.includes(entry));
  // Additions first, so a group that needs an answer never passes through "none".
  state.steps = state.labels
    .filter((label) => wanted.has(label) && !state.checked.has(label))
    .map((label) => ({ value: label }));
  if (typed !== undefined && round.other === null) {
    log(`checkbox question "${state.question}" takes no typed answer; the text is not sent`);
  } else if (typed !== undefined) {
    // Selecting "Other" while it holds text clears it; selecting it again asks for the text.
    if (state.otherSet) state.steps.push({ value: round.other, typed: null });
    state.steps.push({ value: round.other, typed });
  }
  state.steps.push(...state.labels
    .filter((label) => !wanted.has(label) && state.checked.has(label))
    .map((label) => ({ value: label })));
  state.phase = 'replay';
  state.autoReplies = 0;
}

function replayStep(state, session, answer, sourceId) {
  const step = state.steps.shift();
  if (!step) return false;
  if (!answer(step.value)) return true;
  if (!('typed' in step)) {
    if (!state.checked.delete(step.value)) state.checked.add(step.value);
  } else {
    state.otherSet = step.typed !== null;
    // The `input` request OMP sends next takes the text.
    if (step.typed !== null) session.pendingOther = { sourceId, text: step.typed };
  }
  return true;
}

/**
 * One round of a checkbox question.
 *
 * OMP sends the options as a `select`, toggles the one that comes back and
 * sends the select again, until the answer is its "Done" row. The frame says
 * how many options are checked, not which.
 *
 * The plugin asks once instead. Rounds before the dialog find the checked
 * options (toggle one, read the count, toggle it back), so the dialog opens
 * with the form's own selection and OMP still holds that selection while the
 * user decides. Rounds after the dialog replay the user's choice and finish.
 *
 * @returns {Promise<boolean>} false when the rounds do not behave like this
 *   loop; the caller then shows the round as an ordinary select
 */
export async function handleCheckboxRound(frame, round, session, { ask, reply, withdrawn, log }) {
  if (!round.continues) session.checkbox = createState(round);
  const state = session.checkbox;
  // Accepting a new round retires the previous reply before this dialog can open.
  state.lastReplyId = null;
  if (state.plain) return false;
  const showPlainly = (reason) => {
    log(`checkbox question "${state.question}" ${reason}; showing its rounds one by one`);
    state.plain = true;
    return false;
  };
  // Finding the checked options takes two rounds per label, replaying a choice fewer.
  if (state.autoReplies > 2 * state.labels.length + 4) return showPlainly('keeps coming back');
  /** Answer the round without asking. False when OMP withdrew it: the question is over. */
  const answer = (value) => {
    state.autoReplies += 1;
    return reply(frame.id, { value });
  };

  if (state.phase === 'discover') {
    const result = discover(state, round, answer, showPlainly);
    if (result !== null) return result;
  }

  for (;;) {
    if (state.phase === 'ask') {
      const details = Array.isArray(frame.optionDetails) ? frame.optionDetails : [];
      const answered = await ask(frame, {
        question: state.question,
        header: '',
        options: state.labels.map((label, index) => ({
          label,
          description: details[index]?.description ?? '',
          ...(state.checked.has(label) ? { selected: true } : {}),
        })),
        multiSelect: true,
        // Without its "Done" row OMP accepts nothing less than one answer.
        required: state.required || round.done === null,
        ...(round.other === null ? { choiceOnly: true } : {}),
      });
      if (answered === null || withdrawn.has(frame.id)) {
        reply(frame.id, { cancelled: true });
        session.checkbox = null;
        return true;
      }
      planReplay(state, round, answered, log);
    }

    if (replayStep(state, session, answer, frame.id)) return true;
    if (round.done !== null) {
      reply(frame.id, { value: round.done });
      session.checkbox = null;
      return true;
    }
    // Nothing is selected and OMP offers no way to finish: the group needs an answer.
    state.required = true;
    state.phase = 'ask';
  }
}
