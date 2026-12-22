import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { normalizeExecutionScope, currentExecutionScope, withExecutionScope } from './execution-scope.js';

const makeScope = () => `${randomUUID()}/${randomUUID()}`;

test('scope accepts only an opaque binding/turn pair', () => {
  const scope = makeScope();
  assert.equal(normalizeExecutionScope(scope), scope);
  for (const value of [null, {}, '/private/project/path', 'PRIVATE_PROMPT', `${scope}/extra`]) {
    assert.equal(normalizeExecutionScope(value), '');
  }
});

test('file exchange supports a symbolic temporary root', () => {
  const temporaryRoot = realpathSync(tmpdir());
  const fixture = mkdtempSync(join(temporaryRoot, 'ccgui-scope-linked-'));
  try {
    const physical = join(fixture, 'physical');
    const alias = join(fixture, 'alias');
    mkdirSync(physical);
    symlinkSync(physical, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const env = { ...process.env, TEMP: alias, TMP: alias, TMPDIR: alias };
    delete env.NODE_TEST_CONTEXT;
    const output = execFileSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=^real permission/question/plan', fileURLToPath(import.meta.url)], {
      env,
      timeout: 20_000,
      stdio: 'pipe',
      encoding: 'utf8',
    });
    assert.match(output, /# tests 1\r?\n/);
    assert.match(output, /# pass 1\r?\n/);
  } finally {
    assert.equal(dirname(resolve(fixture)), temporaryRoot);
    assert.ok(basename(fixture).startsWith('ccgui-scope-linked-'));
    assert.equal(realpathSync(fixture), resolve(fixture));
    rmSync(fixture, { recursive: true, force: true });
  }
});

test('parallel asynchronous dialogs retain separate captured scopes', async () => {
  const first = makeScope();
  const second = makeScope();
  const values = await Promise.all([first, second].map(scope => withExecutionScope(scope, async () => {
    await new Promise(resolvePromise => setTimeout(resolvePromise, 1));
    return currentExecutionScope();
  })));
  assert.deepEqual(values, [first, second]);
  assert.equal(currentExecutionScope(), '');
});

test('an explicitly unowned inter-turn callback suppresses an inherited old scope', async () => {
  await withExecutionScope(makeScope(), async () => {
    assert.notEqual(currentExecutionScope(), '');
    await withExecutionScope(undefined, async () => assert.equal(currentExecutionScope(), ''));
    assert.notEqual(currentExecutionScope(), '');
  });
  assert.equal(currentExecutionScope(), '');
});

test('real permission/question/plan file exchange carries correlation without changing decisions', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ccgui-office-scope-'));
  try {
    const script = `
      import assert from 'node:assert/strict';
      import { readdirSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
      import { join } from 'node:path';
      import { withExecutionScope } from './utils/execution-scope.js';
      import { canUseTool, requestPermissionFromJava, requestPlanApproval } from './permission-handler.js';
      import { createPreToolUseHook } from './services/claude/permission-mode.js';
      const directory = process.env.CLAUDE_PERMISSION_DIR;
      const scope = process.env.CCGUI_TEST_EXECUTION_SCOPE;
      const ask = options => () => canUseTool('AskUserQuestion', { questions: [] }, options);
      const answer = { answers: { selected: 'ok' } };
      const respond = (prefix, pending, response, toolUseId) => {
        const filename = readdirSync(directory).find(name => name.startsWith(prefix) && !name.includes('-response-'));
        assert.ok(filename, 'request file for ' + prefix);
        const request = JSON.parse(readFileSync(join(directory, filename), 'utf8'));
        assert.equal(request.executionScope, scope);
        assert.equal(request.toolUseId, toolUseId);
        unlinkSync(join(directory, filename));
        const responsePrefix = prefix === 'request-' ? 'response-' : prefix.replace(/-$/, '-response-');
        writeFileSync(join(directory, responsePrefix + process.env.CLAUDE_SESSION_ID + '-' + request.requestId + '.json'), JSON.stringify(response));
        return pending;
      };
      const planResponse = { approved: false, targetMode: 'default' };
      const cases = [
        ['ask-user-question-', ask({ toolUseID: 'ask-1' }), answer, 'ask-1'],
        ['ask-user-question-', ask(), answer],
        ['request-', () => requestPermissionFromJava('Bash', { command: 'TEST_ONLY' }), { allow: false }],
        ['request-', () => requestPermissionFromJava('Bash', { command: 'TEST_ONLY' }, { toolUseId: 'perm-1' }), { allow: false }, 'perm-1'],
        ['plan-approval-', () => requestPlanApproval({ plan: 'TEST_ONLY', allowedPrompts: [] }), planResponse],
        ['plan-approval-', () => requestPlanApproval({ plan: 'TEST_ONLY', allowedPrompts: [] }, 'plan-1'), planResponse, 'plan-1']
      ];
      for (const [prefix, start, response, toolUseId] of cases) {
        const result = await respond(prefix, withExecutionScope(scope, start), response, toolUseId);
        if (prefix === 'request-') assert.equal(result, false);
        if (prefix === 'plan-approval-') assert.equal(result.approved, false);
        if (prefix === 'ask-user-question-') {
          assert.equal(result.behavior, 'allow');
          assert.deepEqual(result.updatedInput, { questions: [], ...answer });
        }
      }
      const hook = createPreToolUseHook({ value: 'plan' }, process.cwd());
      const hookCases = [
        ['plan-approval-', { tool_name: 'ExitPlanMode', tool_use_id: 'plan-hook-1', tool_input: { plan: 'TEST_ONLY', allowedPrompts: [] } }, planResponse, 'plan-hook-1'],
        ['request-', { tool_name: 'Edit', tool_use_id: 'edit-hook-1', tool_input: { file_path: join(process.cwd(), 'notes.txt') } }, { allow: false }, 'edit-hook-1'],
        ['request-', { tool_name: 'Bash', tool_use_id: 'bash-hook-1', tool_input: { command: 'TEST_ONLY' } }, { allow: false }, 'bash-hook-1']
      ];
      for (const [prefix, payload, response, toolUseId] of hookCases) {
        const decision = await respond(prefix, withExecutionScope(scope, () => hook(payload)), response, toolUseId);
        assert.equal(decision.hookSpecificOutput.permissionDecision, 'deny');
      }
    `;
    execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: new URL('..', import.meta.url),
      env: { ...process.env, CLAUDE_PERMISSION_DIR: directory, CLAUDE_SESSION_ID: 'office-scope-test', CCGUI_TEST_EXECUTION_SCOPE: makeScope() },
      timeout: 10_000,
      stdio: 'pipe',
    });
  } finally {
    // Only the fresh directory owned by this test can be removed.
    assert.equal(dirname(resolve(directory)), resolve(tmpdir()));
    assert.ok(basename(directory).startsWith('ccgui-office-scope-'));
    assert.equal(realpathSync(directory).toLowerCase(), join(realpathSync(tmpdir()), basename(directory)).toLowerCase());
    rmSync(directory, { recursive: true, force: true });
  }
});
