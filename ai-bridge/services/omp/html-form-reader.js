import { parseHtml, isElement, descendants, named, controlsIn, closest, contains, textContent } from './html-form-dom.js';
import {
  isSkipped, isBlock, isHeading, styleOf, appendSpan, normalizeSpans, spansText, flattenLine, spansOf,
} from './html-form-spans.js';

const IGNORED_INPUTS = new Set(['button', 'file', 'image', 'reset', 'submit']);

function numberAttribute(element, name) {
  const raw = element.attributes.get(name);
  if (raw === undefined || raw.trim() === '') return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? value : undefined;
}

// A new reader owns the traversal state for exactly one form.
class FormReader {
  fields = [];
  cards = [];
  // Inside a `<card>`: content only, no controls and no sections.
  inCard = false;
  // Radio and checkbox groups by type and name, with the section and the block of their first option.
  groups = new Map();
  // `<label for>` elements by the id of the control they name.
  labelFor = new Map();
  section = { title: [], blocks: [] };
  sections = [this.section];
  inline = [];
  fieldsetDepth = 0;

  /** Emit the inline content collected so far as a text block. */
  flush(heading) {
    const spans = normalizeSpans(this.inline);
    this.inline = [];
    if (spans.length > 0) this.section.blocks.push({ kind: 'text', spans, heading });
  }

  walkChildren(element, style) {
    for (const child of element.children) this.walk(child, style);
  }

  walk(node, style) {
    if (!isElement(node)) {
      appendSpan(this.inline, node, style);
      return;
    }
    const tag = node.name;
    if (isSkipped(tag)) return;
    if (this.readControlOrGroup(node, style)) return;
    if (this.readContentBlock(node, style)) return;
    if (isHeading(tag) || isBlock(tag) || tag === 'fieldset') {
      this.flush(false);
      this.walkChildren(node, style);
      this.flush(isHeading(tag));
      return;
    }
    this.walkChildren(node, styleOf(tag) ?? style);
  }

  // A false return lets the ordinary block or inline traversal handle the node.
  readControlOrGroup(node, style) {
    switch (node.name) {
      case 'input':
      case 'select':
      case 'textarea':
        this.addControl(node, undefined);
        return true;
      case 'label':
        this.addLabel(node, style);
        return true;
      case 'fieldset':
        // A card has no sections: a fieldset in one is a plain block.
        if (this.inCard) return false;
        this.addFieldset(node);
        return true;
      case 'booldeck':
        if (!this.inCard) this.addDeck(node);
        return true;
      case 'card':
        // A card inside a card is a card of the deck on its own.
        if (this.inCard) return true;
        return false;
      default:
        return false;
    }
  }

  readContentBlock(node, style) {
    const tag = node.name;
    switch (tag) {
      case 'br':
        appendSpan(this.inline, '\n', undefined);
        return true;
      case 'hr':
        this.flush(false);
        return true;
      case 'legend':
        this.flush(false);
        this.walkChildren(node, style);
        this.flush(true);
        return true;
      case 'ul':
      case 'ol':
        this.addList(node, tag === 'ol');
        return true;
      case 'pre': {
        this.flush(false);
        // A Mermaid diagram: `<pre class="mermaid">` or `<pre><code class="language-mermaid">`.
        const elements = node.children.filter(isElement);
        const code = elements.length === 1 && elements[0].name === 'code' ? elements[0] : undefined;
        const classes = `${node.attributes.get('class') ?? ''} ${code?.attributes.get('class') ?? ''}`;
        this.section.blocks.push(/(?:^|\s)(?:language-)?mermaid(?:\s|$)/i.test(classes)
          ? { kind: 'mermaid', source: textContent(node).trim() }
          : { kind: 'pre', text: textContent(node).replace(/^\n/, '').trimEnd() });
        return true;
      }
      case 'table':
        this.addTable(node);
        return true;
      case 'img': {
        const src = node.attributes.get('src')?.trim();
        if (!src) return true;
        this.flush(false);
        this.section.blocks.push({ kind: 'image', src, alt: (node.attributes.get('alt') ?? '').trim() });
        return true;
      }
      case 'svg': {
        this.flush(false);
        const title = node.children.find((child) => isElement(child) && child.name === 'title');
        const alt = node.attributes.get('aria-label')?.trim() || flattenLine(title ? textContent(title) : '');
        this.section.blocks.push({ kind: 'svg', alt });
        return true;
      }
      default:
        return false;
    }
  }

  /** A `<booldeck>`: each `<card>` in it is a yes/no question; anything else inside is dropped. */
  addDeck(deck) {
    this.flush(false);
    const sideLabel = (element, side) => element.attributes.get(side)?.replace(/\s+/g, ' ').trim() || undefined;
    const yes = sideLabel(deck, 'yes') ?? 'Yes';
    const no = sideLabel(deck, 'no') ?? 'No';
    const outer = this.section;
    this.inCard = true;
    for (const card of descendants(deck, named('card'))) {
      this.section = { title: [], blocks: [] };
      this.walkChildren(card, undefined);
      this.flush(false);
      this.cards.push({
        name: card.attributes.get('name') ?? '',
        blocks: this.section.blocks,
        yes: sideLabel(card, 'yes') ?? yes,
        no: sideLabel(card, 'no') ?? no,
      });
    }
    this.inCard = false;
    this.section = outer;
  }

  addLabel(label, style) {
    const controls = controlsIn(label);
    if (controls.length === 0) {
      // The text of a `<label for>` belongs to its control, which is elsewhere. A label that
      // also wraps its control is read here: omp 19.1 and 19.2 skip it, and its field with it.
      const target = label.attributes.get('for');
      if (target && this.labelFor.get(target) === label) return;
      this.walkChildren(label, style);
      return;
    }
    this.flush(false);
    const spans = spansOf(label);
    for (const control of controls) this.addControl(control, spans);
  }

  startSection(title) {
    if (this.section.blocks.length === 0 && this.section.title.length === 0) {
      this.section.title = title;
      return;
    }
    this.section = { title, blocks: [] };
    this.sections.push(this.section);
  }

  addFieldset(fieldset) {
    this.flush(false);
    const legend = fieldset.children.find((child) => isElement(child) && child.name === 'legend');
    if (this.fieldsetDepth > 0) {
      // A nested fieldset stays in the outer section; its legend becomes a heading.
      if (legend) this.walk(legend, undefined);
    } else {
      this.startSection(legend ? spansOf(legend) : []);
    }
    this.fieldsetDepth += 1;
    for (const child of fieldset.children) {
      if (child !== legend) this.walk(child, undefined);
    }
    this.flush(false);
    this.fieldsetDepth -= 1;
    if (this.fieldsetDepth === 0) this.startSection([]);
  }

  addList(list, ordered) {
    this.flush(false);
    if (controlsIn(list).length > 0) {
      // A list of controls is layout, not content.
      this.walkChildren(list, undefined);
      this.flush(false);
      return;
    }
    const items = list.children
      .filter((child) => isElement(child) && child.name === 'li')
      .map((item) => spansOf(item))
      .filter((spans) => spans.length > 0);
    if (items.length > 0) this.section.blocks.push({ kind: 'list', items, ordered });
  }

  addTable(table) {
    this.flush(false);
    const rows = descendants(table, named('tr')).filter((row) => closest(row, 'table') === table);
    const cellsOf = (row) => row.children.filter((cell) => isElement(cell) && (cell.name === 'td' || cell.name === 'th'));
    if (controlsIn(table).length === 0) {
      const cells = rows.map((row) => cellsOf(row).map((cell) => spansOf(cell)));
      let headerRows = 0;
      while (headerRows < rows.length
        && (closest(rows[headerRows], 'thead') !== null || cellsOf(rows[headerRows]).every(named('th')))) {
        headerRows += 1;
      }
      if (cells.some((row) => row.length > 0)) this.section.blocks.push({ kind: 'table', rows: cells, headerRows });
      return;
    }
    // A table of controls (a decision matrix): the text of each row becomes a line, and a
    // control without a label of its own borrows its column header.
    let header = [];
    for (const row of rows) {
      const cells = cellsOf(row);
      if (cells.every(named('th')) && controlsIn(row).length === 0) {
        header = cells.map((cell) => spansOf(cell));
        continue;
      }
      const text = [];
      for (const cell of cells) {
        if (controlsIn(cell).length > 0) continue;
        const spans = spansOf(cell);
        if (spans.length === 0) continue;
        if (text.length > 0) appendSpan(text, ' · ', undefined);
        for (const span of spans) appendSpan(text, span.text, span.style);
      }
      if (text.length > 0) this.section.blocks.push({ kind: 'text', spans: text, heading: false });
      cells.forEach((cell, column) => {
        for (const control of controlsIn(cell)) {
          const own = closest(control, 'label');
          const spans = spansOf(own && contains(cell, own) ? own : cell);
          this.addControl(control, spans.length > 0 ? spans : header[column] ?? []);
        }
      });
    }
  }

  addField(field) {
    const block = { kind: 'field', field };
    this.fields.push(field);
    this.section.blocks.push(block);
    return block;
  }

  /** @param {FormSpan[]|undefined} wrapping the text of the `<label>` (or table cell) the control sits in */
  addControl(control, wrapping) {
    this.flush(false);
    if (this.inCard) return;
    let label = wrapping ?? [];
    if (label.length === 0) {
      // A control outside any label: `<label for>`, then `aria-label`, then `title`.
      const id = control.attributes.get('id');
      const detached = id ? this.labelFor.get(id) : undefined;
      const text = control.attributes.get('aria-label') ?? control.attributes.get('title');
      label = detached ? spansOf(detached) : text ? normalizeSpans([{ text }]) : [];
    }
    const name = control.attributes.get('name') ?? '';
    const required = control.attributes.has('required');
    // Last resort: the control name, `sentry_dsn` as `sentry dsn`.
    const nameLabel = name ? [{ text: name.replace(/[_-]+/g, ' ') }] : [];
    // A placeholder is one hint row: its line breaks collapse to single spaces.
    const placeholder = (control.attributes.get('placeholder') ?? '').replace(/[^\S\n]*\r?\n\s*/g, ' ');
    if (control.name === 'select') {
      const multi = control.attributes.has('multiple');
      const options = descendants(control, named('option')).map((option) => {
        const text = flattenLine(textContent(option));
        return {
          value: option.attributes.get('value') ?? text,
          label: [{ text }],
          checked: option.attributes.has('selected'),
          disabled: option.attributes.has('disabled'),
        };
      });
      // A single select always has a selection: its first enabled option unless one is marked.
      if (!multi && !options.some((option) => option.checked)) {
        const first = options.find((option) => !option.disabled);
        if (first) first.checked = true;
      }
      this.addField({ kind: 'choice', name, multi, select: true, other: false, label, options, required });
      return;
    }
    if (control.name === 'textarea') {
      this.addField({
        kind: 'text',
        name,
        type: 'textarea',
        label: label.length > 0 ? label : nameLabel,
        value: textContent(control).replace(/^\r?\n/, ''),
        placeholder,
        required,
        minLength: numberAttribute(control, 'minlength'),
        maxLength: numberAttribute(control, 'maxlength'),
      });
      return;
    }
    const type = (control.attributes.get('type') ?? 'text').toLowerCase();
    // A hidden input keeps the form's own value; OMP adds it to the answer itself.
    if (IGNORED_INPUTS.has(type) || type === 'hidden') return;
    const value = control.attributes.get('value');
    if (type === 'radio' || type === 'checkbox') {
      const option = {
        value: value ?? 'on',
        label: label.length > 0 ? label : [{ text: value ?? name }],
        checked: control.attributes.has('checked'),
        disabled: control.attributes.has('disabled'),
      };
      const key = `${type}\0${name}`;
      const group = this.groups.get(key);
      if (group) {
        group.field.options.push(option);
        group.field.required ||= required;
        // Blocks between this option and the group's first one belong to the group.
        if (group.section === this.section && this.section.blocks.at(-1) !== group.block) {
          group.block.optionsEnd = this.section.blocks.length;
        }
        return;
      }
      const field = {
        kind: 'choice', name, multi: type === 'checkbox', select: false, other: false, label: [], options: [option], required,
      };
      this.groups.set(key, { field, section: this.section, block: this.addField(field) });
      return;
    }
    this.addField({
      kind: 'text',
      name,
      type,
      label: label.length > 0 ? label : nameLabel,
      value: value ?? '',
      placeholder,
      required,
      min: numberAttribute(control, 'min'),
      max: numberAttribute(control, 'max'),
      pattern: control.attributes.get('pattern'),
      minLength: numberAttribute(control, 'minlength'),
      maxLength: numberAttribute(control, 'maxlength'),
    });
  }

  read(root) {
    const controlIds = new Set(controlsIn(root).map((control) => control.attributes.get('id')).filter(Boolean));
    for (const label of descendants(root, named('label'))) {
      const target = label.attributes.get('for');
      if (target && controlIds.has(target) && !this.labelFor.has(target)) this.labelFor.set(target, label);
    }
    this.walkChildren(root, undefined);
    this.flush(false);
    for (const field of this.fields) {
      // The UI adds free text to a radio or checkbox group of two or more options that offers none itself.
      if (field.kind === 'choice' && !field.select && field.options.length >= 2) {
        field.other = !field.options.some((option) => /^\s*other\b/i.test(spansText(option.label)));
      }
    }
    return { sections: this.sections.filter((part) => part.blocks.length > 0 || part.title.length > 0), fields: this.fields, cards: this.cards };
  }
}

/**
 * @typedef {{ text: string, style?: 'code'|'strong'|'em'|'mark' }} FormSpan
 * @typedef {{ value: string, label: FormSpan[], checked: boolean, disabled: boolean }} ChoiceOption
 * @typedef {{ kind: 'choice', name: string, multi: boolean, select: boolean, other: boolean, label: FormSpan[],
 *   options: ChoiceOption[], required: boolean }} ChoiceField
 *   a radio group, a checkbox group (`multi`) or a `<select>`; `other`: free text is an answer too
 * @typedef {{ kind: 'text', name: string, type: string, label: FormSpan[], value: string, placeholder: string,
 *   required: boolean, min?: number, max?: number, pattern?: string, minLength?: number, maxLength?: number }} TextField
 *   an `<input>` of that `type`, or a `textarea`
 * @typedef {ChoiceField|TextField} FormField
 * @typedef {{ name: string, blocks: object[], yes: string, no: string }} SwipeCard
 *   one yes/no question of a `<booldeck>`: its content, and what its two answers are called
 *
 * @param {string} html
 * @returns {{ sections: { title: FormSpan[], blocks: object[] }[], fields: FormField[], cards: SwipeCard[] }}
 *   a section is a top-level `<fieldset>`, titled by its legend, or the content between two
 */
export function parseHtmlForm(html) {
  const document = parseHtml(html);
  // Content outside the first `<form>` is ignored when there is one.
  const root = descendants(document, named('form'))[0] ?? document;
  return new FormReader().read(root);
}
