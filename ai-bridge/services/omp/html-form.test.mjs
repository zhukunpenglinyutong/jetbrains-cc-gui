import test from 'node:test';
import assert from 'node:assert/strict';
import { formAnswer, formEntries, formQuestion } from './html-form.js';

test('a form is read with OMP\'s HTML rules: implied end tags, character references, detached labels', () => {
  const entries = formEntries(`
    <form>
      <p>Pick a region
      <fieldset><legend>Deploy</legend>
        <select name=region><option value="eu&amp;west">EU West<option selected>US East<option disabled>Mars</select>
        <label for="msg">Commit message</label>
        <textarea id="msg" name="message" required minlength="3">
fix: retry</textarea>
      </fieldset>
    </form>`);

  assert.deepEqual(entries.map((entry) => formQuestion(entry)), [
    {
      // The fieldset ends the open paragraph, so its text is context and the legend is the question.
      question: 'Deploy',
      header: '',
      detail: 'Pick a region',
      // An option that cannot be chosen is not offered.
      options: [{ label: 'EU West', description: '' }, { label: 'US East', description: '', selected: true }],
      multiSelect: false,
      required: true,
      choiceOnly: true,
    },
    { question: 'Commit message', header: '', options: [], multiSelect: false, required: true, defaultText: 'fix: retry' },
  ]);
  // A label is shown, the option's value is sent; without a `value` the option text is the value.
  assert.equal(formAnswer(entries[0], ['EU West']).value, 'eu&west');
  assert.equal(formAnswer(entries[0], ['US East']).value, 'US East');
});

test('a label that wraps its control and also points at it with `for` still gives a field', () => {
  const entries = formEntries(`<form>
    <label for="v">Version <input id="v" name="version" value="1.2.3" required placeholder="e.g.
      2.0.0"></label>
    <label for="n">Notes</label><textarea id="n" name="notes"></textarea>
  </form>`);

  assert.deepEqual(entries.map((entry) => formQuestion(entry)), [
    {
      question: 'Version',
      header: '',
      options: [],
      multiSelect: false,
      required: true,
      defaultText: '1.2.3',
      // A placeholder is one line.
      placeholder: 'e.g. 2.0.0',
    },
    // A label that only points at its control is that control's label, and no text of the form.
    { question: 'Notes', header: '', options: [], multiSelect: false, required: false },
  ]);
});

test('the form text around a field is its detail, as Markdown that shows the text literally', () => {
  const [entry] = formEntries(`
    <form>
      <h3>Rollout</h3>
      <p>Run <code>npm test</code> first.<br>2. Costs *nothing*</p>
      <ul><li>fast<li>safe</ul>
      <pre>
- old
</pre>
      <pre class="mermaid">flowchart LR
  old --> new</pre>
      <table><tr><th>Plan<th>Cost</tr><tr><td>A|B<td><code>1|2</code></table>
      <label>Go? <input name="go"></label>
      <p>Thanks</p>
    </form>`);

  assert.equal(entry.question, 'Go?');
  assert.equal(entry.context, [
    '**Rollout**',
    'Run `npm test` first&#46;  \n2&#46; Costs &#42;nothing&#42;',
    '- fast\n- safe',
    '```\n- old\n```',
    // The dialog draws a diagram from its source.
    '```mermaid\nflowchart LR\n  old --> new\n```',
    '| Plan | Cost |\n| --- | --- |\n| A&#124;B | `1\\|2` |',
    // The last field also carries the text after it.
    'Thanks',
  ].join('\n\n'));
});

test('typed text joins a checkbox group as its "Other" answer, and text that spells an option value is that option', () => {
  const [entry] = formEntries(`<form>
    <label><input type="checkbox" name="tools" value="ci"> CI</label>
    <label><input type="checkbox" name="tools" value="docs"> Docs</label>
  </form>`);

  assert.deepEqual(formAnswer(entry, ['CI', 'terraform']).value, ['ci', 'terraform']);
  assert.deepEqual(formAnswer(entry, ['CI', 'docs']).value, ['ci', 'docs']);
  // OMP rejects a value that comes twice.
  assert.deepEqual(formAnswer(entry, ['CI', 'ci']).value, ['ci']);
  assert.deepEqual(formAnswer(entry, []).value, []);
});

test('typed text that spells an option that cannot be chosen is left out, and the answer is flagged', () => {
  const [entry] = formEntries(`<form>
    <label><input type="checkbox" name="db" value="pg"> Postgres</label>
    <label><input type="checkbox" name="db" value="sqlite"> SQLite</label>
    <label><input type="checkbox" name="db" value="redis" disabled> Redis</label>
  </form>`);

  // OMP fails the whole answer when it names a disabled option.
  assert.deepEqual(formAnswer(entry, ['Postgres', 'redis']), { value: ['pg'], error: '"redis" cannot be chosen' });
});

test('a prefilled text the dialog sends back trimmed goes to OMP as the form has it', () => {
  const [entry] = formEntries('<form><textarea name="patch">\n  if (ready) {\n    run();\n  }\n</textarea></form>');

  assert.equal(formAnswer(entry, ['if (ready) {\n    run();\n  }']).value, '  if (ready) {\n    run();\n  }\n');
  assert.equal(formAnswer(entry, ['run();']).value, 'run();');
});

test('a group that offers its own "Other" option takes no typed answer', () => {
  const [entry] = formEntries(`<form>
    <label><input type="radio" name="db" value="pg"> Postgres</label>
    <label><input type="radio" name="db" value="other"> Other (say which below)</label>
  </form>`);

  assert.equal(formQuestion(entry).choiceOnly, true);
  assert.equal(formAnswer(entry, ['MySQL']).value, undefined);
});

test('matrix rows keep header labels, independent defaults and control values', () => {
  const entries = formEntries(`<form><table>
    <tr><th>Layer</th><th>On</th><th>Off</th></tr>
    <tr><td>DB</td><td><input type=radio name=db value=yes checked></td><td><input type=radio name=db value=no></td></tr>
    <tr><td>UI</td><td><input type=radio name=ui value=show></td><td><input type=radio name=ui value=hide checked></td></tr>
  </table></form>`);

  assert.deepEqual(entries.map(({ field }) => field.name), ['db', 'ui']);
  const [db, ui] = entries.map((entry) => formQuestion(entry));
  const on = { label: 'On', description: '' };
  const off = { label: 'Off', description: '' };
  assert.deepEqual([db.question, ui.question], ['DB', 'UI']);
  assert.deepEqual(db.options, [{ ...on, selected: true }, off]);
  assert.deepEqual(ui.options, [on, { ...off, selected: true }]);
  assert.equal(formAnswer(entries[0], ['Off']).value, 'no');
  assert.equal(formAnswer(entries[1], ['On']).value, 'show');
});

test('interleaved fields retain the first group position and answers follow option order', () => {
  const entries = formEntries(`<form>
    <label for=first>Docs</label><input id=first type=checkbox name=tools value=d>
    <input name=mode type=radio checked value=fast>
    <label>CI<input type=checkbox name=tools value=c required></label>
    <input type=radio name=mode value=slow>
  </form>`);

  assert.deepEqual(entries.map(({ field }) => field.name), ['tools', 'mode']);
  assert.equal(formQuestion(entries[0]).required, true);
  assert.deepEqual(formAnswer(entries[0], ['CI', 'Docs']).value, ['d', 'c']);
  assert.equal(formQuestion(entries[1]).options[0].selected, true);
  const [next] = formEntries('<input id=first name=tools type=checkbox value=other>');
  assert.deepEqual(formQuestion(next).options, [{ label: 'other', description: '' }]);
});
