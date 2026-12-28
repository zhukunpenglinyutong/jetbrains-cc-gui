import { formAnswer, formEntries, formQuestion } from './html-form.js';

/**
 * The `ask` tool's form: one dialog with a question per named field and per
 * card, answered with the values by control name.
 *
 * OMP takes an answer that breaks its field's constraints (`required`,
 * `min`, `pattern`, ...): its own form flags such an answer and leaves it to
 * the user. So does this one: those answers are asked once more, with what
 * is wrong, and then go as they are given.
 */
export async function handleForm(frame, { requestAnswers, answerLabels, withdrawn, reply, log }) {
  const entries = formEntries(typeof frame.html === 'string' ? frame.html : '');
  if (entries.length === 0) {
    log('form request has no field the dialog can ask about; cancelling it');
    reply(frame.id, { cancelled: true });
    return;
  }
  const ids = new Map(entries.map((entry, index) => [entry, `${frame.id}:${index}`]));
  /** One dialog for `asking`; resolves the answer of each of its entries, or null when it was dismissed. */
  const askEntries = async (asking) => {
    const answers = await requestAnswers({
      questions: asking.map(({ entry, flagged }) => ({ id: ids.get(entry), ...formQuestion(entry, flagged) })),
      provider: 'omp',
    });
    // A submitted dialog names every question it asked, the blank ones too.
    if (!answers || typeof answers !== 'object' || Object.keys(answers).length === 0) return null;
    return new Map(asking.map(({ entry }) => [entry, answerLabels(answers[ids.get(entry)])]));
  };

  const given = await askEntries(entries.map((entry) => ({ entry })));
  if (given === null) {
    reply(frame.id, { cancelled: true });
    return;
  }
  const answered = new Map(entries.map((entry) => [entry, formAnswer(entry, given.get(entry))]));
  const review = entries.flatMap((entry) => {
    const { error } = answered.get(entry);
    return error ? [{ entry, flagged: { error, answer: given.get(entry) } }] : [];
  });
  // Once OMP gave up on the form there is nothing left to look at again.
  if (review.length > 0 && !withdrawn.has(frame.id)) {
    // Dismissing this dialog cancels nothing: the answers stay as they were given.
    const corrected = await askEntries(review);
    for (const [entry, answer] of corrected ?? []) answered.set(entry, formAnswer(entry, answer));
  }
  // A field without a value (no option chosen, a skipped card) is left out, as a browser leaves it out.
  reply(frame.id, {
    data: Object.fromEntries(entries.flatMap((entry) => {
      const { value } = answered.get(entry);
      return value === undefined ? [] : [[entry.field.name, value]];
    })),
  });
}
