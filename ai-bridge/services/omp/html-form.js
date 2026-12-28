/**
 * OMP's `ask` form as questions for the plugin's dialog.
 *
 * From omp 19.1 on, the `ask` tool sends its whole HTML form in one `form`
 * request and takes the submitted values back by control name. The plugin's
 * dialog asks questions, so every named field becomes one: a radio group or a
 * `<select>` a single choice, a checkbox group a multi-select, an input or a
 * textarea a typed answer, a card of a `<booldeck>` a yes/no choice. The form
 * text around a field goes along as the question's detail.
 *
 * The HTML is read with OMP's own rules: its `packages/utils/src/dom/parser.ts`,
 * and `parse.ts` and `data.ts` under `packages/coding-agent/src/tools/html-form`.
 * OMP checks the names and the value shapes of an answer against its own
 * reading of the form and fails the whole `ask` call on a mismatch, so both
 * sides must find the same fields, option values and value shapes. Keep these
 * modules in step with those three: they follow omp 19.4. omp 19.1 and 19.2 read
 * one form differently (see `addLabel`), and have no decks.
 */

import { parseHtmlForm } from './html-form-reader.js';
import { spansText, flattenLine } from './html-form-spans.js';

/** @typedef {import('./html-form-reader.js').FormField} FormField */

// ---- Values, as OMP's `data.ts` shapes and checks them ----

/** Whether a choice field reports an array (checkbox group, multi-select) rather than one value. */
const isArrayChoice = (field) => field.multi && field.options.length > 1;

/**
 * What is wrong with `value` as an answer for `field`, or undefined when nothing is.
 * OMP's own form flags such an answer and takes it all the same.
 *
 * @param {FormField} field
 * @param {string|number|string[]|undefined} value
 * @returns {string|undefined}
 */
function fieldError(field, value) {
  if (field.kind === 'choice') {
    const empty = value === undefined || (Array.isArray(value) && value.length === 0);
    if (!field.required || !empty) return undefined;
    return isArrayChoice(field) ? 'Select at least one' : 'Required';
  }
  const text = value === undefined ? '' : String(value);
  if (text.trim() === '') return field.required ? 'Required' : undefined;
  if (field.type === 'number' || field.type === 'range') {
    const number = Number(text);
    if (!Number.isFinite(number)) return 'Enter a number';
    if (field.min !== undefined && number < field.min) return `Must be at least ${field.min}`;
    if (field.max !== undefined && number > field.max) return `Must be at most ${field.max}`;
  }
  if (field.minLength !== undefined && text.length < field.minLength) return `Needs at least ${field.minLength} characters`;
  if (field.maxLength !== undefined && text.length > field.maxLength) return `At most ${field.maxLength} characters`;
  if (field.type === 'email' && !/^[^\s@]+@[^\s@]+$/.test(text)) return 'Enter an email address';
  if (field.type === 'url' && !URL.canParse(text)) return 'Enter a full URL';
  if (field.pattern) {
    let pattern;
    try {
      // Anchored, as HTML matches `pattern`. One that does not compile is ignored.
      pattern = new RegExp(`^(?:${field.pattern})$`, 'v');
    } catch {
      return undefined;
    }
    if (!pattern.test(text)) return `Must match ${field.pattern.length > 40 ? `${field.pattern.slice(0, 39)}…` : field.pattern}`;
  }
  return undefined;
}

// ---- Questions for the dialog ----

/** Text as Markdown shows it literally: every ASCII punctuation mark becomes a character reference. */
const escapeMarkdown = (text) => text.replace(/[!-/:-@[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);
/** A URL as a Markdown link destination: nothing in it may end the destination early. */
const markdownUrl = (url) => url
  .replace(/[\s<>\\`]/g, (char) => encodeURIComponent(char))
  .replaceAll('(', '%28')
  .replaceAll(')', '%29');

/** Spans as one Markdown paragraph. Code keeps its style; a `<br>` stays a line break. */
function inlineMarkdown(spans) {
  return spans.map(({ text, style }) => {
    if (style !== 'code' || /[`\n]/.test(text) || text.trim() === '') return escapeMarkdown(text);
    const [, before, code, after] = /^(\s*)(.*?)(\s*)$/.exec(text);
    return `${before}\`${code}\`${after}`;
  }).join('').replaceAll('\n', '  \n');
}

function tableMarkdown({ rows, headerRows }) {
  const width = Math.max(...rows.map((cells) => cells.length));
  // A cell is one line, and a `|` in its code would end it.
  const row = (cells) => `| ${Array.from({ length: width }, (_, column) => (
    inlineMarkdown(cells[column] ?? []).replace(/\s*\n/g, ' ').replaceAll('|', '\\|')
  )).join(' | ')} |`;
  // Markdown has no table without a header row.
  const [header, ...body] = headerRows > 0 ? rows : [[], ...rows];
  return [row(header), `|${' --- |'.repeat(width)}`, ...body.map(row)].join('\n');
}

/** `text` as a fenced code block, with a fence longer than any run of backticks in it. */
function fencedBlock(text, language = '') {
  const fence = '`'.repeat(Math.max(3, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length + 1)));
  return `${fence}${language}\n${text}\n${fence}`;
}

/**
 * A block of form text for the question's detail, which the dialog renders as
 * Markdown; `text` is its plain text. Null for a block with nothing to show.
 */
function contextPart(block) {
  switch (block.kind) {
    case 'text': {
      const text = spansText(block.spans);
      return { text, markdown: block.heading ? `**${escapeMarkdown(flattenLine(text))}**` : inlineMarkdown(block.spans) };
    }
    case 'list':
      return {
        text: block.items.map(spansText).join('\n'),
        markdown: block.items
          .map((item, index) => `${block.ordered ? `${index + 1}.` : '-'} ${inlineMarkdown(item)}`)
          .join('\n'),
      };
    case 'pre':
      return block.text.trim() === '' ? null : { text: block.text, markdown: fencedBlock(block.text) };
    case 'mermaid':
      // The dialog draws the diagram.
      return block.source === '' ? null : { text: block.source, markdown: fencedBlock(block.source, 'mermaid') };
    case 'table':
      return { text: block.rows.map((cells) => cells.map(spansText).join(' | ')).join('\n'), markdown: tableMarkdown(block) };
    case 'image':
      // The webview loads pictures over https only; any other is named instead.
      return {
        text: '',
        markdown: /^https:\/\//i.test(block.src)
          ? `![${escapeMarkdown(block.alt)}](${markdownUrl(block.src)})`
          : escapeMarkdown(`[Picture: ${block.alt || block.src}]`),
      };
    case 'svg':
      return { text: '', markdown: escapeMarkdown(block.alt ? `[Picture: ${block.alt}]` : '[Picture]') };
    default:
      return null;
  }
}

/**
 * The question each field answers: its own label, else the text block right
 * before it (`<p>Which database?</p>` above a radio group), else its section
 * title, else the label of its only option (a single checkbox), else its name.
 */
function fieldQuestions(form) {
  const questions = new Map();
  for (const section of form.sections) {
    const title = spansText(section.title);
    let caption = '';
    for (const block of section.blocks) {
      if (block.kind !== 'field') {
        caption = block.kind === 'text' ? spansText(block.spans) : '';
        continue;
      }
      const { field } = block;
      const lone = field.kind === 'choice' && field.options.length === 1 ? spansText(field.options[0].label) : '';
      questions.set(field, flattenLine(spansText(field.label) || caption || title || lone || field.name));
      caption = '';
    }
  }
  return questions;
}

/**
 * The form text each of the `asked` fields is shown with: section titles and
 * text since the previous asked field, text between the field's own options
 * (unless another asked field sits among them) and, for the last field, the
 * text after it. Text that already is the field's question is left out.
 *
 * @returns {{ contexts: Map<FormField, string>, rest: string }} Markdown; `rest` is the form's
 *   text when no field was there to take it
 */
function fieldContexts(form, questions, asked) {
  const parts = new Map();
  let pending = [];
  let last;
  for (const section of form.sections) {
    const title = flattenLine(spansText(section.title));
    if (title) pending.push({ text: title, markdown: `**${escapeMarkdown(title)}**` });
    let owner;
    let ownerEnd = 0;
    for (const [index, block] of section.blocks.entries()) {
      if (block.kind === 'field') {
        if (!asked.has(block.field)) continue;
        const question = questions.get(block.field);
        owner = pending.filter((part) => flattenLine(part.text) !== question);
        parts.set(block.field, owner);
        pending = [];
        last = owner;
        const end = block.optionsEnd ?? 0;
        const interrupted = section.blocks
          .some((later, at) => at > index && at < end && later.kind === 'field' && asked.has(later.field));
        ownerEnd = interrupted ? 0 : end;
        continue;
      }
      const part = contextPart(block);
      if (!part) continue;
      if (owner && index < ownerEnd) owner.push(part);
      else pending.push(part);
    }
  }
  const rest = last ? [] : pending;
  last?.push(...pending);
  const markdown = (own) => own.map((part) => part.markdown).join('\n\n');
  return { contexts: new Map(Array.from(parts, ([field, own]) => [field, markdown(own)])), rest: markdown(rest) };
}

/** The options of `field` that can be picked, by the label the dialog shows: it tells options apart by their label. */
function fieldChoices(field) {
  const taken = new Set();
  return field.options.flatMap((option, index) => {
    if (option.disabled) return [];
    const text = flattenLine(spansText(option.label)) || option.value || `Option ${index + 1}`;
    let label = text;
    for (let copy = 2; taken.has(label); copy += 1) label = `${text} (${copy})`;
    taken.add(label);
    return [{ label, index }];
  });
}

/**
 * What the form asks, in the order it is asked: its named fields in form
 * order, then the named cards of its `<booldeck>` decks.
 *
 * @param {string} html the `html` of a `form` request
 * @returns {{ field: FormField, question: string, context: string,
 *   choices: { label: string, index: number }[] }[]}
 *   `context` is Markdown; `choices` are the options that can be picked. A card comes as a
 *   choice field whose options have the values `true`, `false` and, for "Skip", none.
 */
export function formEntries(html) {
  const form = parseHtmlForm(html);
  const questions = fieldQuestions(form);
  const entries = form.fields.flatMap((field) => {
    if (!field.name) return [];
    const choices = field.kind === 'choice' ? fieldChoices(field) : [];
    // Nothing can be picked: OMP keeps the field as the form has it.
    if (field.kind === 'choice' && choices.length === 0) return [];
    return [{ field, question: questions.get(field) || field.name, context: '', choices }];
  });
  // The text around a field that is not asked stays with the ones that are.
  const { contexts, rest } = fieldContexts(form, questions, new Set(entries.map((entry) => entry.field)));
  for (const entry of entries) entry.context = contexts.get(entry.field) ?? '';

  // The first card carries the form's text when no field does.
  let intro = rest;
  const side = (value, text) => ({ value, label: [{ text }], checked: false, disabled: false });
  for (const card of form.cards) {
    // An answer goes back under the card's name.
    if (!card.name) continue;
    // The card's question is its first text, else what its first picture shows.
    const title = card.blocks.findIndex((block) => block.kind === 'text');
    const picture = card.blocks.find((block) => (block.kind === 'image' || block.kind === 'svg') && block.alt);
    const question = title >= 0 ? spansText(card.blocks[title].spans) : picture?.alt ?? '';
    const own = card.blocks.flatMap((block, index) => {
      const part = index === title ? null : contextPart(block);
      return part ? [part.markdown] : [];
    });
    const field = {
      kind: 'choice',
      name: card.name,
      multi: false,
      select: false,
      other: false,
      label: [],
      // OMP takes `true` or `false` for a card and nothing for one that was skipped.
      options: [side(true, card.yes), side(false, card.no), side(undefined, 'Skip')],
      required: false,
    };
    entries.push({
      field,
      question: flattenLine(question) || card.name,
      context: [intro, ...own].filter(Boolean).join('\n\n'),
      choices: fieldChoices(field),
    });
    intro = '';
  }
  return entries;
}

/**
 * One entry as a question of the plugin's dialog (everything but its `id`).
 *
 * @param {{ error: string, answer: string[] }} [flagged] the answer given before and what is wrong
 *   with it: the question opens with that answer
 */
export function formQuestion({ field, question, context, choices }, flagged) {
  const detail = [flagged ? `**${escapeMarkdown(flagged.error)}**` : '', context].filter(Boolean).join('\n\n');
  const shared = { question, header: '', ...(detail ? { detail } : {}) };
  if (field.kind === 'text') {
    const text = flagged ? flagged.answer[0] ?? '' : field.value;
    return {
      ...shared,
      options: [],
      multiSelect: false,
      required: field.required,
      ...(text ? { defaultText: text } : {}),
      ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      ...(field.type === 'password' ? { isSecret: true } : {}),
    };
  }
  return {
    ...shared,
    options: choices.map(({ label, index }) => ({
      label,
      description: '',
      ...((flagged ? flagged.answer.includes(label) : field.options[index].checked) ? { selected: true } : {}),
    })),
    multiSelect: field.multi,
    // A single `<select>` always holds one of its options.
    required: field.required || (field.select && !field.multi),
    ...(field.other ? {} : { choiceOnly: true }),
  };
}

/**
 * What a field submits for the dialog's answer, and what is wrong with that
 * answer, if anything.
 *
 * `value` is one option value for a radio group, a single `<select>` or a lone
 * checkbox (undefined when nothing is chosen), an array for a checkbox group
 * or a multi-select, the text of a text field (a number for a `number` or
 * `range` input), `true` or `false` for a card (undefined when it was skipped).
 *
 * @param {string[]} answer the chosen labels and the typed text, without blanks
 * @returns {{ value: string|number|boolean|string[]|undefined, error: string|undefined }}
 */
export function formAnswer({ field, choices }, answer) {
  if (field.kind === 'text') {
    const typed = answer[0] ?? '';
    // The dialog trims what it submits: a prefilled text that comes back trimmed was left as it is.
    const text = typed === field.value.trim() ? field.value : typed;
    const number = (field.type === 'number' || field.type === 'range') && text.trim() !== '' ? Number(text) : NaN;
    const value = Number.isFinite(number) ? number : text;
    return { value, error: fieldError(field, value) };
  }
  const checked = new Set();
  let typed;
  for (const label of field.multi ? answer : answer.slice(0, 1)) {
    const choice = choices.find((candidate) => candidate.label === label);
    if (choice) checked.add(choice.index);
    else if (field.other) typed = label.trim();
  }
  // To OMP, text that spells an option's value is that option, and a disabled option is no answer.
  let unavailable;
  if (typed !== undefined && field.options.some((option) => option.value === typed)) {
    const spelled = field.options.findIndex((option) => !option.disabled && option.value === typed);
    if (spelled >= 0) checked.add(spelled);
    else unavailable = typed;
    typed = undefined;
  }
  // OMP takes each value once, also when two options share it.
  const values = [...new Set(field.options.flatMap((option, index) => (checked.has(index) ? [option.value] : [])))];
  const value = isArrayChoice(field) ? (typed ? [...values, typed] : values) : typed || values[0];
  return {
    value,
    error: unavailable === undefined ? fieldError(field, value) : `${JSON.stringify(unavailable)} cannot be chosen`,
  };
}
