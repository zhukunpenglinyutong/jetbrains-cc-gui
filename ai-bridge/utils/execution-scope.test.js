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
      import { readdirSync, readFileSync, writeFileSync, unlinkSync, renameSync, symlinkSync } from 'node:fs';
      import { join } from 'node:path';
      import { withExecutionScope } from './utils/execution-scope.js';
      import { canUseTool, requestPermissionFromJava, requestPlanApproval } from './permission-handler.js';
      import { createPreToolUseHook } from './services/claude/permission-mode.js';
      const directory = process.env.CLAUDE_PERMISSION_DIR;
      const scope = process.env.CCGUI_TEST_EXECUTION_SCOPE;
      const ask = options => canUseTool('AskUserQuestion', { questions: [] }, options);
      const answer = { answers: { selected: 'ok' } };
      const exchange = (prefix, start, response, toolUseId) => {
        const pending = withExecutionScope(scope, start);
        const filename = readdirSync(directory).find(name => name.startsWith(prefix) && !name.includes('-response-'));
        assert.ok(filename, 'request file for ' + prefix);
        const request = JSON.parse(readFileSync(join(directory, filename), 'utf8'));
        assert.equal(request.executionScope, scope);
        assert.equal(request.toolUseId, toolUseId);
        assert.equal(request.acknowledgeDecision, true);
        renameSync(join(directory, filename), join(directory, filename + '.pending'));
        const responsePrefix = prefix === 'request-' ? 'response-' : prefix.replace(/-$/, '-response-');
        writeFileSync(join(directory, responsePrefix + process.env.CLAUDE_SESSION_ID + '-' + request.requestId + '.json'), JSON.stringify(response));
        return pending;
      };
      const planResponse = { approved: false, targetMode: 'default' };
      for (const toolUseID of ['ask-1', undefined]) {
        const result = await exchange('ask-user-question-', () => ask({ toolUseID }), answer, toolUseID);
        assert.equal(result.behavior, 'allow');
        assert.deepEqual(result.updatedInput, { questions: [], ...answer });
      }
      const bash = { command: 'TEST_ONLY' };
      const allowed = await exchange('request-', () => requestPermissionFromJava('Bash', bash), { allow: false });
      assert.equal(allowed, false);
      const rejected = await exchange('plan-approval-', () => requestPlanApproval({}), planResponse);
      assert.equal(rejected.approved, false);

      const hook = createPreToolUseHook({ value: 'plan' }, directory);
      const plan = join(directory, 'PLAN.md');
      const write = await hook({ tool_name: 'Write', tool_input: { file_path: plan } });
      assert.equal(write.hookSpecificOutput.permissionDecision, 'allow');
      const expectDenied = async (tool_name, tool_input) => {
        const isPlan = tool_name === 'ExitPlanMode';
        const tool_use_id = tool_name + '-call';
        const start = () => hook({ tool_name, tool_input, tool_use_id });
        const result = await exchange(isPlan ? 'plan-approval-' : 'request-', start,
          isPlan ? planResponse : { allow: false }, tool_use_id);
        assert.equal(result.hookSpecificOutput.permissionDecision, 'deny');
      };
      await expectDenied('ExitPlanMode', { plan: 'TEST_ONLY' });
      await expectDenied('Bash', bash);
      await expectDenied('Edit', { file_path: join(directory + '-other', 'PLAN.md') });
      await expectDenied('MultiEdit', { file_path: 'notes.txt', edits: [{ file_path: plan }] });
      if (process.platform !== 'win32') {
        symlinkSync('notes.txt', plan);
        await expectDenied('Edit', { file_path: plan });
        unlinkSync(plan);
      }
      const accepted = await exchange('request-', () => requestPermissionFromJava('Bash', bash), { allow: true });
      assert.equal(accepted, true);
      const consumeAck = () => {
        const files = readdirSync(directory);
        assert.equal(files.length, 1);
        assert.ok(files[0].endsWith('.json.accepted'));
        unlinkSync(join(directory, files[0]));
      };
      consumeAck();
      const approval = { approved: true, targetMode: 'acceptEdits' };
      const failed = await exchange('plan-approval-', () => requestPlanApproval({}, undefined, undefined,
        async () => 'plan'), approval);
      assert.equal(failed.approved, false);
      assert.deepEqual(readdirSync(directory), []);
      const confirmed = await exchange('plan-approval-', () => requestPlanApproval({}, undefined, undefined,
        async mode => mode), approval);
      assert.equal(confirmed.approved, true);
      consumeAck();
      const { applyPermissionModeToRuntime } = await import('./services/claude/runtime-lifecycle.js');
      const controller = new AbortController();
      const transitions = [];
      const runtime = {
        currentPermissionMode: 'plan',
        permissionModeState: { value: 'plan', executionScope: scope },
        query: { async setPermissionMode(mode) {
          transitions.push(mode);
          if (mode === 'acceptEdits') controller.abort();
        } },
      };
      const live = createPreToolUseHook(runtime.permissionModeState, directory,
        (mode, approval) => applyPermissionModeToRuntime(runtime, mode, approval));
      const interrupted = await exchange('plan-approval-', () =>
        live({tool_name: 'ExitPlanMode'}, 'in-flight', {signal: controller.signal}), approval, 'in-flight');
      assert.equal(interrupted.hookSpecificOutput.permissionDecision, 'deny');
      assert.deepEqual(transitions, ['acceptEdits', 'plan']);
      assert.equal(runtime.currentPermissionMode, 'plan');
      assert.equal(runtime.permissionModeState.value, 'plan');
      assert.deepEqual(readdirSync(directory), []);
      runtime.query.setPermissionMode = async mode => {
        transitions.push(mode);
        if (mode === 'acceptEdits') {
          const pending = readdirSync(directory).find(name => name.endsWith('.pending'));
          unlinkSync(join(directory, pending));
        }
      };
      const retired = await exchange('plan-approval-', () =>
        live({ tool_name: 'ExitPlanMode' }, 'retired'), approval, 'retired');
      assert.equal(retired.hookSpecificOutput.permissionDecision, 'deny');
      assert.deepEqual(transitions, ['acceptEdits', 'plan', 'acceptEdits', 'plan']);
      assert.equal(runtime.currentPermissionMode, 'plan');
      assert.equal(runtime.permissionModeState.value, 'plan');
      assert.deepEqual(readdirSync(directory), []);
      // Cancellation wins even when the reply is on disk before the next poll.
      const cancelled = [
        ['request-', options => canUseTool('Bash', bash, options), { allow: true }],
        ['ask-user-question-', ask, answer],
        ['plan-approval-', options => hook({ tool_name: 'ExitPlanMode', tool_input: {} }, options.toolUseID, options), { approved: true }],
      ];
      for (const [prefix, start, reply] of cancelled) {
        const result = await exchange(prefix, () => {
          const controller = new AbortController();
          const pending = start({ signal: controller.signal, toolUseID: 'cancelled' });
          controller.abort();
          return pending;
        }, reply, 'cancelled');
        assert.equal(result.behavior ?? result.hookSpecificOutput.permissionDecision, 'deny');
        assert.deepEqual(readdirSync(directory), []);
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
