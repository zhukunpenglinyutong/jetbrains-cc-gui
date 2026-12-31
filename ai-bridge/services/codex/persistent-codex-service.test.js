import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DaemonOutputWriter } from '../../utils/daemon-output-writer.js';
import {
  deliverProcessEvent,
  getProcessEventQueueStats,
  resetProcessEventQueueForTests,
  setProcessEventMaxAgeForTests,
} from '../../utils/daemon-process-events.js';
import { CodexAppServerService } from './codex-appserver-service.js';
import { THREAD_ID as PEER_THREAD_ID, TURN_ID as PEER_TURN_ID } from './testing/codex-stdio-peer.js';
import { CodexAppServerClient } from './codex-appserver-client.js';

// The persistent service writes process-level NDJSON via
// process.stdout._originalStdoutWrite when present; install a capture writer
// before importing the module so daemon-mode behavior is observable.
const processLevelLines = [];
process.stdout._originalStdoutWrite = function _testWrite(chunk, encoding, callback) {
  processLevelLines.push(String(chunk));
  if (typeof callback === 'function') {
    callback();
  }
  return true;
};

const here = dirname(fileURLToPath(import.meta.url));
const peerScript = resolve(here, 'testing', 'codex-stdio-peer.js');
const testCwd = mkdtempSync(join(tmpdir(), 'codex-daemon-test-'));

const {
  codexSendPersistent,
  codexExecutePlanPersistent,
  codexReviewPersistent,
  codexCompactPersistent,
  codexPreconnectPersistent,
  codexValidateSupplierPersistent,
  codexUpdateSettingsPersistent,
  codexRespondInteractionPersistent,
  codexSteerPersistent,
  codexGetCapabilities,
  codexAbortTurnPersistent,
  codexResetRuntimePersistent,
  codexReleaseThreadPersistent,
  codexShutdownPersistentRuntimes,
  getCodexRuntimeSnapshot,
  filterCodexProjectThreads,
  projectThreadFileChanges,
  codexReadThreadPersistent,
  codexReadHistoryPagePersistent,
  codexListThreadsPersistent,
  codexListModelsPersistent,
  codexCountThreadMessagesPersistent,
  setCodexPristineBaseEnv,
  buildTurnSettings,
} = await import('./persistent-codex-service.js');

setCodexPristineBaseEnv({ ...process.env, CODEX_HOME: join(testCwd, 'native-home') });

test('async question responses traverse daemon controls during a running send and after completion', async () => {
  for (const completed of [false, true]) {
    const data = { channelId: `async-question-${completed}`, cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix(completed ? 'async-question-completed' : 'async-question'),
      message: 'Ask a question', clientMessageId: `async-message-${completed}` };
    const dependencies = { titleDependencies: { enabled: async () => false } };
    const send = codexSendPersistent(data, dependencies);
    let interaction;
    for (let i = 0; i < 200 && !interaction; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 20));
      interaction = codexEvents().find(event => event.kind === 'interactionRequested' && event.channelId === data.channelId);
    }
    assert.ok(interaction, 'async message becomes a routed dialog');
    if (completed) assert.equal((await send).outcome, 'completed');
    const reply = await codexRespondInteractionPersistent({ ...data, rpcId: interaction.payload.rpcId,
      result: { answers: { 'question-1': { answers: ['B'] } } } });
    assert.equal(reply.replied, true);
    if (completed) {
      assert.ok(reply.followUp?.text.includes('\nB'));
      assert.equal((await codexSendPersistent({ ...data, threadId: reply.followUp.threadId,
        message: reply.followUp.text, clientMessageId: 'async-follow-up' }, dependencies)).outcome, 'completed');
    } else {
      assert.equal(reply.followUp, undefined);
      assert.equal((await send).outcome, 'completed');
    }
    const answer = codexEvents().find(event => event.channelId === data.channelId && event.kind === 'itemCompleted'
      && event.payload.item.id === 'async-answer');
    assert.ok(answer.payload.item.text.includes('\nB'));
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('daemon sends keep changing editor context separate without rebuilding the runtime', async () => {
  const channelId = 'editor-context';
  const data = { channelId, cwd: testCwd, codexCommandPrefix: peerCommandPrefix('editor-context') };
  for (const [message, file] of [['inspect the selection', 'App.java'], ['look here now', 'Service.java']]) {
    const result = await codexSendPersistent({ ...data, message,
      additionalContext: { ide_context: { kind: 'application', value: `Active file: ${file}` } } },
    { titleDependencies: { enabled: async () => false } });
    assert.equal(result.outcome, 'completed');
  }
  const items = codexEvents().filter(event => event.channelId === channelId && event.kind === 'itemCompleted');
  const users = items.filter(event => event.payload.item.type === 'userMessage');
  assert.deepEqual(users.map(event => event.payload.item.content), ['inspect the selection', 'look here now']
    .map(text => [{ type: 'text', text }]));
  const turns = items.filter(event => event.payload.item.type === 'agentMessage').map(event => JSON.parse(event.payload.item.text));
  assert.deepEqual(turns.map(turn => turn.additionalContext.ide_context.value), ['Active file: App.java', 'Active file: Service.java']);
  assert.ok(items.every(event => event.runtimeGeneration === 1));
});

test('a package upgrade behind the same CLI path restarts the runtime only between turns', { skip: process.platform === 'win32' }, async () => {
  // Homebrew links bin/codex to Caskroom/codex/<version>/bin/codex and swaps that target on upgrade.
  const root = mkdtempSync(join(tmpdir(), 'codex-cask-'));
  // Each build answers differently, so a turn shows which build served it.
  for (const [version, scenario] of [['1', 'async-question'], ['2', 'editor-context']]) {
    mkdirSync(join(root, version));
    writeFileSync(join(root, version, 'codex'),
      `#!/bin/sh\nexec "${process.execPath}" "${peerScript}" --scenario ${scenario} "$@"\n`);
    chmodSync(join(root, version, 'codex'), 0o755);
  }
  const link = join(root, 'codex');
  symlinkSync(join(root, '1', 'codex'), link);
  const data = { channelId: 'cask-upgrade', cwd: testCwd, codexCommandPrefix: [link],
    message: 'Ask a question', clientMessageId: 'cask-first' };
  const dependencies = { titleDependencies: { enabled: async () => false } };
  const send = codexSendPersistent(data, dependencies);
  let interaction;
  for (let i = 0; i < 200 && !interaction; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 20));
    interaction = codexEvents().find(event => event.kind === 'interactionRequested' && event.channelId === data.channelId);
  }
  assert.ok(interaction, 'the first turn is waiting for an answer');
  unlinkSync(link);
  symlinkSync(join(root, '2', 'codex'), link);
  // A control during the turn sees the new target but must not restart the running runtime.
  assert.equal((await codexRespondInteractionPersistent({ ...data, rpcId: interaction.payload.rpcId,
    result: { answers: { 'question-1': { answers: ['B'] } } } })).replied, true);
  assert.equal((await send).outcome, 'completed');
  assert.equal(getCodexRuntimeSnapshot().sessions.find(session => session.sessionKey.startsWith(data.channelId)).runtimeGeneration, 1);
  // The old build would ask its question again and never complete this turn.
  const second = await Promise.race([codexSendPersistent({ ...data, clientMessageId: 'cask-second' }, dependencies),
    new Promise(resolve => setTimeout(() => resolve({ outcome: 'still on the old build' }), 10_000))]);
  assert.equal(second.outcome, 'completed');
  const generations = codexEvents().filter(event => event.channelId === data.channelId && event.kind === 'itemCompleted')
    .map(event => event.runtimeGeneration);
  assert.equal(generations[0], 1);
  assert.equal(generations.at(-1), 2, 'the next turn starts on the upgraded build');
  await codexResetRuntimePersistent({ ...data, dispose: true });
});

// The webview mirrors this mapping when it derives an access scope from the
// permission mode (deriveCodexAccessScopeFromMode). A drift here is what made a
// Full Auto session keep running inside the workspace sandbox.
test('Full Auto maps to danger-full-access without approvals', () => {
  const settings = buildTurnSettings({ permissionMode: 'bypassPermissions' });
  assert.equal(settings.approvalPolicy, 'never');
  assert.equal(settings.sandbox, 'danger-full-access');
});

test('native auto review stays inside the workspace sandbox', () => {
  const settings = buildTurnSettings({ permissionMode: 'auto' });
  assert.equal(settings.approvalPolicy, 'on-request');
  assert.equal(settings.approvalsReviewer, 'auto_review');
  assert.equal(settings.sandbox, 'workspace-write');
});

test('default mode enforces read-only manual file review while plan mode stays independent', () => {
  for (const extra of [
    {},
    { approvalPreset: 'request', sandboxSelection: 'workspace-write' },
    { approvalPreset: 'full-access', approvalPolicy: 'never', approvalsReviewer: 'auto_review',
      sandboxSelection: 'danger-full-access' },
    { sandbox: 'workspace-write' },
  ]) {
    const settings = buildTurnSettings({ permissionMode: 'default', ...extra });
    assert.equal(settings.approvalPolicy, 'on-request');
    assert.equal(settings.approvalsReviewer, 'user');
    assert.equal(settings.sandbox, 'read-only');
  }
  const planDefault = buildTurnSettings({ permissionMode: 'plan' });
  assert.equal(planDefault.approvalPolicy, 'on-request');
  assert.equal(planDefault.approvalsReviewer, 'user');
  assert.equal(planDefault.sandbox, 'workspace-write');

  const planIndependent = buildTurnSettings({
    permissionMode: 'plan',
    approvalPreset: 'full-access',
    sandboxSelection: 'danger-full-access',
  });
  assert.equal(planIndependent.approvalPolicy, 'never');
  assert.equal(planIndependent.approvalsReviewer, 'auto_review');
  assert.equal(planIndependent.sandbox, 'danger-full-access');

  const acceptEdits = buildTurnSettings({ permissionMode: 'acceptEdits' });
  assert.equal(acceptEdits.approvalPolicy, 'on-request');
  assert.equal(acceptEdits.approvalsReviewer, 'user');
  assert.equal(acceptEdits.sandbox, 'workspace-write');
});

test('Ultra selects native delegation in both effort fields without changing access or instructions', () => {
  for (const [permissionMode, expectedSandbox] of [['default', 'read-only'], ['plan', 'workspace-write']]) {
    const settings = buildTurnSettings({ model: 'gpt-6-astra', reasoningEffort: 'ultra', permissionMode });
    assert.equal(settings.effort, 'ultra');
    assert.equal(settings.collaborationMode.settings.reasoning_effort, 'ultra',
      'native collaboration settings take precedence over the top-level effort');
    assert.equal(settings.collaborationMode.mode, permissionMode);
    assert.equal(settings.collaborationMode.settings.developer_instructions, null);
    assert.equal(settings.approvalPolicy, 'on-request');
    assert.equal(settings.approvalsReviewer, 'user');
    assert.equal(settings.sandbox, expectedSandbox);
    assert.equal(settings.multiAgentMode, undefined, 'the deprecated native field must not replace Ultra');
  }
});

test('an explicit per-turn sandbox selection wins over the mode mapping for non-default modes', () => {
  const settings = buildTurnSettings({
    permissionMode: 'acceptEdits',
    sandboxSelection: 'danger-full-access',
  });
  assert.equal(settings.sandbox, 'danger-full-access');
  assert.equal(settings.approvalPolicy, 'on-request');
});

test('settings updates enforce read-only manual review only for default mode and preserve it across partial updates', async (context) => {
  const updateSettings = context.mock.method(CodexAppServerService.prototype, 'updateSettings');
  const base = { channelId: 'settings-update-modes', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('permission-settings') };

  await codexUpdateSettingsPersistent({ ...base, settings: {
    permissionMode: 'default',
    collaborationMode: 'default',
    approvalPreset: 'full-access',
    approvalPolicy: 'never',
    approvalsReviewer: 'auto_review',
    sandboxPolicy: { type: 'dangerFullAccess' },
    sandboxSelection: 'danger-full-access',
  } });
  const defaultDesired = updateSettings.mock.calls.at(-1).arguments[0];
  assert.equal(defaultDesired.sandbox, 'read-only');
  assert.equal(defaultDesired.sandboxPolicy, undefined);
  assert.equal(defaultDesired.approvalPolicy, 'on-request');
  assert.equal(defaultDesired.approvalsReviewer, 'user');
  assert.equal(defaultDesired.permissionMode, undefined);

  // Partial update/restore omitting permissionMode must keep Suggest Mode read-only.
  await codexUpdateSettingsPersistent({ ...base, settings: {
    sandboxSelection: 'workspace-write',
    sandboxSource: 'user',
  } });
  const partialDefaultDesired = updateSettings.mock.calls.at(-1).arguments[0];
  assert.equal(partialDefaultDesired.sandbox, 'read-only');
  assert.equal(partialDefaultDesired.approvalPolicy, 'on-request');
  assert.equal(partialDefaultDesired.approvalsReviewer, 'user');

  // Switching to Plan Mode via a partial update restores the saved non-default sandbox.
  await codexUpdateSettingsPersistent({ ...base, settings: {
    permissionMode: 'plan',
    collaborationMode: 'plan',
  } });
  const planRestoredDesired = updateSettings.mock.calls.at(-1).arguments[0];
  assert.equal(planRestoredDesired.sandbox, 'workspace-write');
  assert.equal(planRestoredDesired.collaborationMode.mode, 'plan');

  // Plan Mode keeps independent sandbox and approval choices.
  await codexUpdateSettingsPersistent({ ...base, settings: {
    permissionMode: 'plan',
    collaborationMode: 'plan',
    approvalPreset: 'full-access',
    sandboxSelection: 'danger-full-access',
  } });
  const planIndependentDesired = updateSettings.mock.calls.at(-1).arguments[0];
  assert.equal(planIndependentDesired.sandbox, 'danger-full-access');
  assert.equal(planIndependentDesired.approvalPolicy, 'never');
  assert.equal(planIndependentDesired.approvalsReviewer, 'auto_review');

  await codexUpdateSettingsPersistent({ ...base, permissionMode: 'acceptEdits', settings: {
    approvalPreset: 'request', sandboxSelection: 'workspace-write',
  } });
  const acceptEditsDesired = updateSettings.mock.calls.at(-1).arguments[0];
  assert.equal(acceptEditsDesired.sandbox, 'workspace-write');
  assert.equal(acceptEditsDesired.approvalPolicy, 'on-request');
  assert.equal(acceptEditsDesired.approvalsReviewer, 'user');

  await codexUpdateSettingsPersistent({ ...base, settings: {
    approvalPreset: 'full-access', sandboxSelection: 'danger-full-access',
  } });
  const fullAutoDesired = updateSettings.mock.calls.at(-1).arguments[0];
  assert.equal(fullAutoDesired.sandbox, 'danger-full-access');
  assert.equal(fullAutoDesired.approvalPolicy, 'never');
});

test('a saved sandbox is not replayed over unrelated updates or a new read-only mode', async (context) => {
  const update = context.mock.method(CodexAppServerService.prototype, 'updateSettings');
  const base = { channelId: 'scope-updates', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('permission-settings') };
  await codexUpdateSettingsPersistent({ ...base, settings: { sandboxSelection: 'danger-full-access' } });
  await codexUpdateSettingsPersistent({ ...base, settings: { model: 'new-model' } });
  assert.equal(update.mock.calls.at(-1).arguments[0].sandbox, undefined);
  await codexUpdateSettingsPersistent({ ...base, permissionMode: 'readOnly' });
  assert.equal(update.mock.calls.at(-1).arguments[0].sandbox, 'read-only');
});

test('an implicit full-access default does not become a saved sandbox selection', async (context) => {
  const update = context.mock.method(CodexAppServerService.prototype, 'updateSettings');
  const base = { channelId: 'preset-defaults', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('permission-settings') };
  await codexUpdateSettingsPersistent({ ...base, settings: { approvalPreset: 'full-access' } });
  assert.equal(update.mock.calls.at(-1).arguments[0].sandbox, 'danger-full-access');
  await codexUpdateSettingsPersistent({ ...base, settings: { approvalPreset: 'sandboxed-auto' } });
  assert.equal(update.mock.calls.at(-1).arguments[0].sandbox, 'workspace-write');
});

for (const preset of ['full-access', 'sandboxed-auto']) {
  test(`restoring ${preset} and an explicit read-only sandbox works in either order`, async () => {
    const scope = { permissionMode: 'plan', sandboxSelection: 'read-only', sandboxSource: 'user' };
    const approval = { permissionMode: 'plan', approvalPreset: preset };
    for (const [first, second] of [[scope, approval], [approval, scope]]) {
      const channelId = `${preset}-${first === scope ? 'scope' : 'preset'}-first`;
      const base = { channelId, cwd: testCwd, codexCommandPrefix: peerCommandPrefix('permission-settings') };
      await codexUpdateSettingsPersistent({ ...base, settings: first });
      await codexUpdateSettingsPersistent({ ...base, settings: second });
      const result = await codexSendPersistent({ ...base, message: 'check restored access' },
        { titleDependencies: { enabled: async () => false } });
      assert.equal(result.outcome, 'completed');
      const item = codexEvents().find(event => event.channelId === channelId && event.kind === 'itemCompleted');
      const actual = JSON.parse(item.payload.item.text);
      assert.equal(actual.threadSandbox, 'read-only');
      assert.equal(actual.sandboxPolicy.type, 'readOnly');
      assert.equal(actual.approvalPolicy, 'never');
    }
  });
}

test('rejected plans cannot change the permission mode inherited by partial updates', async (context) => {
  const update = context.mock.method(CodexAppServerService.prototype, 'updateSettings');
  const base = { channelId: 'rejected-plan', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('native-items') };
  await codexSendPersistent({ ...base, permissionMode: 'plan', message: 'plan a change' },
    { titleDependencies: { enabled: async () => false } });
  const plan = codexEvents().find(event => event.kind === 'planUpdated' && event.payload.authoritative);
  await codexUpdateSettingsPersistent({ ...base, settings: { permissionMode: 'default' } });
  const request = { ...base, threadId: plan.threadId, planItemId: plan.payload.item.id,
    planText: plan.payload.item.text, permissionMode: 'plan' };
  await assert.rejects(codexExecutePlanPersistent({ ...request, planItemId: 'stale' }), { code: 'STALE_PLAN' });
  await codexUpdateSettingsPersistent({ ...base, settings: { sandboxSelection: 'workspace-write' } });
  assert.equal(update.mock.calls.at(-1).arguments[0].sandbox, 'read-only');

  context.mock.method(CodexAppServerService.prototype, 'readOnly', async () => { throw new Error('offline'); });
  await assert.rejects(codexExecutePlanPersistent(request), /offline/);
  await codexUpdateSettingsPersistent({ ...base, settings: { approvalPreset: 'full-access' } });
  assert.equal(update.mock.calls.at(-1).arguments[0].approvalPolicy, 'on-request');
});

test('Stop during plan verification cancels before the native turn starts', async t => {
  const data = { channelId: 'plan-stop', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('native-items') };
  await codexSendPersistent({ ...data, permissionMode: 'plan', message: 'plan a change' },
    { titleDependencies: { enabled: async () => false } });
  const plan = codexEvents().find(event => event.kind === 'planUpdated' && event.payload.authoritative);
  const original = CodexAppServerClient.prototype.request;
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const requests = t.mock.method(CodexAppServerClient.prototype, 'request', async function (method, ...args) {
    if (method === 'thread/turns/list') {
      entered.resolve();
      await resume.promise;
    }
    return original.call(this, method, ...args);
  });
  const execution = codexExecutePlanPersistent({ ...data, threadId: plan.threadId, planItemId: plan.payload.item.id,
    planText: plan.payload.item.text });
  await entered.promise;
  const stop = await codexAbortTurnPersistent(data);
  resume.resolve();
  assert.equal((await execution).outcome, 'cancelled');
  assert.equal(stop.stopped, true);
  assert.equal(requests.mock.calls.some(call => call.arguments[0] === 'turn/start'), false);
});

test('settings changed during plan verification cannot be overwritten by the pending execution', async (context) => {
  const base = { channelId: 'verification-race', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('native-items') };
  await codexSendPersistent({ ...base, permissionMode: 'plan', message: 'plan a change' },
    { titleDependencies: { enabled: async () => false } });
  const plan = codexEvents().find(event => event.kind === 'planUpdated' && event.payload.authoritative);
  const request = { ...base, threadId: plan.threadId, planItemId: plan.payload.item.id,
    planText: plan.payload.item.text, permissionMode: 'plan' };
  const execute = codexExecutePlanPersistent(request);
  await codexUpdateSettingsPersistent({ ...base, settings: { permissionMode: 'default' } });
  await assert.rejects(execute, /settings changed/i);
  assert.equal(codexEvents().filter(event => event.kind === 'turnStarted').length, 1);
  const update = context.mock.method(CodexAppServerService.prototype, 'updateSettings');
  await codexUpdateSettingsPersistent({ ...base, settings: { sandboxSelection: 'workspace-write' } });
  assert.equal(update.mock.calls.at(-1).arguments[0].sandbox, 'read-only');
});

test('Suggest -> Plan -> Suggest -> Execute plan prompts for file approval on both accept and decline', async () => {
  for (const decision of ['accept', 'decline']) {
    const runDir = mkdtempSync(join(tmpdir(), `codex-plan-exec-${decision}-`));
    const channelId = `plan-exec-suggest-${decision}`;
    const base = {
      channelId,
      cwd: runDir,
      codexCommandPrefix: peerCommandPrefix('plan-execute-file-approval'),
    };
    const dependencies = { titleDependencies: { enabled: async () => false } };

    // 1. Start in Suggest Mode with the default workspace-write selection.
    await codexUpdateSettingsPersistent({
      ...base,
      settings: {
        collaborationMode: 'default',
        approvalPreset: 'request',
        sandboxSelection: 'workspace-write',
        sandboxSource: 'default',
        permissionMode: 'default',
      },
    });

    // 2. Switch to Plan Mode and complete a plan that creates a file.
    await codexUpdateSettingsPersistent({
      ...base,
      settings: {
        collaborationMode: 'plan',
        approvalPreset: 'request',
        sandboxSelection: 'workspace-write',
        sandboxSource: 'default',
        permissionMode: 'plan',
      },
    });
    const planTurn = await codexSendPersistent({
      ...base,
      permissionMode: 'plan',
      collaborationMode: 'plan',
      approvalPreset: 'request',
      sandboxSelection: 'workspace-write',
      message: 'Plan creating created-by-plan.txt',
      clientMessageId: `cm-plan-create-${decision}`,
    }, dependencies);
    assert.equal(planTurn.outcome, 'completed');

    // 3. Switch back to Suggest Mode using the webview payload shape, followed by a
    //    partial settings update omitting permissionMode (as during restore/Settings edits).
    await codexUpdateSettingsPersistent({
      ...base,
      settings: {
        collaborationMode: 'default',
        approvalPreset: 'request',
        sandboxSelection: 'workspace-write',
        sandboxSource: 'default',
        permissionMode: 'default',
      },
    });
    if (decision === 'decline') {
      await assert.rejects(codexExecutePlanPersistent({ ...base, threadId: 'th-test-root-0001',
        planItemId: 'stale', planText: 'Old plan', permissionMode: 'plan' }), { code: 'STALE_PLAN' });
    }
    await codexUpdateSettingsPersistent({
      ...base,
      settings: {
        sandboxSelection: 'workspace-write',
        sandboxSource: 'user',
      },
    });

    // 4. Execute the completed plan without passing sandbox overrides; final permissions
    //    must still enforce read-only + on-request + user and prompt before creating the file.
    const executing = codexExecutePlanPersistent({
      ...base,
      threadId: 'th-test-root-0001',
      planItemId: 'plan-create-file',
      planText: 'Create created-by-plan.txt',
    });

    let approval;
    const deadline = Date.now() + 5000;
    while (!approval && Date.now() < deadline) {
      approval = codexEvents().find(event => event.channelId === channelId
        && event.kind === 'interactionRequested'
        && event.payload?.method === 'item/fileChange/requestApproval');
      if (!approval) await new Promise(resolvePromise => setTimeout(resolvePromise, 15));
    }
    assert.ok(approval, `expected item/fileChange/requestApproval before file creation (${decision})`);

    const reply = await codexRespondInteractionPersistent({
      ...base,
      rpcId: approval.payload.rpcId,
      result: { decision },
    });
    assert.equal(reply.replied, true);
    assert.equal((await executing).outcome, 'completed');

    const summaryEvent = codexEvents().filter(event => event.channelId === channelId
      && event.kind === 'itemCompleted'
      && event.payload?.item?.type === 'agentMessage').at(-1);
    assert.ok(summaryEvent, 'expected execution summary item');
    const summary = JSON.parse(summaryEvent.payload.item.text);
    assert.equal(summary.sandboxPolicy?.type, 'readOnly');
    assert.equal(summary.approvalPolicy, 'on-request');
    assert.equal(summary.approvalsReviewer, 'user');
    assert.equal(summary.prompted, true);
    assert.equal(summary.decision, decision);

    const targetPath = join(runDir, 'created-by-plan.txt');
    if (decision === 'accept') {
      assert.equal(summary.applied, true);
      assert.equal(existsSync(targetPath), true);
      assert.equal(readFileSync(targetPath, 'utf8'), 'created from plan\n');
    } else {
      assert.equal(summary.applied, false);
      assert.equal(existsSync(targetPath), false);
    }

    await codexResetRuntimePersistent({ ...base, dispose: true });
  }
});

test('a warm managed to CLI Login switch resolves missing credentials for the new native child', async () => {
  const codexHome = mkdtempSync(join(tmpdir(), 'codex-native-env-'));
  writeFileSync(join(codexHome, 'config.toml'), '[model_providers.fixture]\nenv_key = "CODEMOSS_TEST_NATIVE_KEY"\n');
  const data = { channelId: 'warm-native-env', cwd: testCwd, codexHome,
    codexCommandPrefix: peerCommandPrefix('credential-env') };
  let lookups = 0;
  const dependencies = { titleDependencies: { enabled: async () => false }, nativeEnvironmentDependencies: {
    lookup: async keys => {
      lookups += 1;
      assert.deepEqual(keys, ['CODEMOSS_TEST_NATIVE_KEY']);
      return { CODEMOSS_TEST_NATIVE_KEY: 'fixture-native-value' };
    },
  } };
  assert.equal((await codexSendPersistent({ ...data, authMode: 'managed', message: 'managed request' }, dependencies)).outcome, 'completed');
  assert.equal(lookups, 0);
  const result = await codexSendPersistent({ ...data, authMode: 'cli_login', message: 'native credential request' }, dependencies);
  assert.equal(result.outcome, 'completed');
  assert.equal(lookups, 1);
  const observed = codexEvents().filter(event => event.channelId === data.channelId && event.kind === 'itemCompleted')
    .map(event => JSON.parse(event.payload.item.text).configured);
  assert.deepEqual(observed, [false, true]);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration, 2);
  const rejected = await codexSendPersistent({ ...data, authMode: 'cli_login', message: 'native credential failure' }, dependencies);
  assert.equal(rejected.outcome, 'failed');
  assert.equal(rejected.error.includes('fixture-native-value'), false);
  assert.match(rejected.error, /\[redacted credential\]/);
});

test('full thread projection includes only successful MCP writes and redacts tool output', () => {
  const call = { id: 'write', type: 'mcpToolCall', server: 'jetbrains', tool: 'create_new_file',
    status: 'completed', arguments: { pathInProject: 'a.ts', text: 'ok' }, result: { content: 'private output' } };
  const messages = projectThreadFileChanges({ id: 'whole', turns: [{ id: 't', items: [
    call, { ...call, id: 'read', tool: 'read_file' }, { ...call, id: 'failure', status: 'failed' },
  ] }] });
  assert.deepEqual(messages.map(raw => raw.codexItemId), ['write', 'write:result']);
  assert.equal(JSON.stringify(messages).includes('private output'), false);
});

test('projects all session file changes without the visible history page limit', () => {
  const thread = { id: 'whole', turns: Array.from({ length: 40 }, (_, index) => ({ id: `turn-${index}`, items: [
    { id: `edit-${index}`, type: 'fileChange', status: 'completed', changes: [{ path: `/file-${index}.ts`, kind: 'add', diff: '+created' }] },
    { id: `text-${index}`, type: 'agentMessage', text: 'unrelated' },
  ] })) };
  const messages = projectThreadFileChanges(thread);
  assert.equal(messages.length, 40);
  assert.equal(messages[0].message.content[0].id, 'edit-0');
  assert.equal(messages.at(-1).message.content[0].id, 'edit-39');
  assert.equal(messages[0].codexThreadId, 'whole');
});

test('the current chat access scope reaches both native thread creation and turn settings', async () => {
  const base = { permissionMode: 'bypassPermissions', approvalPreset: 'full-access', sandboxSelection: 'danger-full-access',
    approvalsReviewer: 'user',
    sandboxSource: 'default', cwd: testCwd, message: 'inspect access',
    codexCommandPrefix: peerCommandPrefix('permission-settings') };
  for (const [index, settings, sandbox, policy] of [
    [0, {}, 'danger-full-access', 'never'],
    [1, { approvalPreset: 'request', sandboxSource: 'user', sandboxSelection: 'read-only' }, 'read-only', 'on-request'],
    [2, { approvalPreset: 'request', sandboxSource: 'native', sandboxSelection: 'workspace-write' },
      'workspace-write', 'on-request'],
  ]) {
    const channelId = `permission-${index}`;
    const result = await codexSendPersistent({ ...base, ...settings, channelId },
      { titleDependencies: { enabled: async () => false } });
    assert.equal(result.outcome, 'completed');
    const item = codexEvents().find(event => event.channelId === channelId && event.kind === 'itemCompleted');
    const actual = JSON.parse(item.payload.item.text);
    assert.equal(actual.threadSandbox, sandbox);
    assert.equal(actual.sandboxPolicy.type, { 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite',
      'danger-full-access': 'dangerFullAccess' }[sandbox]);
    assert.equal(actual.approvalPolicy, policy);
  }
});

test('the persistent channel clears Fast with explicit standard input and keeps the cleared tier on later sends', async () => {
  for (const cleared of ['', null]) {
    const channelId = cleared === '' ? 'tier-empty' : 'tier-null';
    const data = { channelId, cwd: testCwd, codexCommandPrefix: peerCommandPrefix('service-tier'),
      message: 'inspect the tier' };
    for (const settings of [{ serviceTier: 'fast' }, { serviceTier: cleared }, {}]) {
      const result = await codexSendPersistent({ ...data, ...settings },
        { titleDependencies: { enabled: async () => false } });
      assert.equal(result.outcome, 'completed');
    }
    const observed = codexEvents().filter(event => event.channelId === channelId && event.kind === 'itemCompleted')
      .map(event => JSON.parse(event.payload.item.text).serviceTier);
    assert.deepEqual(observed, ['priority', 'default', 'default']);
  }
});

test('the opening conversation names its native thread asynchronously and survives a cold metadata read', async () => {
  const data = { channelId: 'title-session', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('session-title'),
    message: '修复命令卡片', clientMessageId: 'title-message' };
  const result = await codexSendPersistent(data, { titleDependencies: { enabled: async () => true, readCustomTitle: async () => null } });
  assert.equal(result.outcome, 'completed');
  const deadline = Date.now() + 4000;
  while (!codexEvents().some(event => event.kind === 'threadNameUpdated') && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 10));
  }
  const event = codexEvents().find(event => event.kind === 'threadNameUpdated');
  assert.equal(event?.payload?.threadName, '修复命令卡片');
  const saved = await codexReadThreadPersistent({ ...data, threadId: event.threadId, params: { includeTurns: false } });
  assert.equal(saved.thread.name, '修复命令卡片');
});

test('the first thread is named while its opening turn is still running', async () => {
  const data = { channelId: 'early-title', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('early-title'),
    message: '先行命名', clientMessageId: 'early-title-message' };
  const sendPromise = codexSendPersistent(data, { titleDependencies: { enabled: async () => true, readCustomTitle: async () => null } });
  const events = () => codexEvents().filter(event => event.channelId === 'early-title');
  let named = false;
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    named = events().some(event => event.kind === 'threadNameUpdated');
    if (named) {
      break;
    }
    await new Promise(done => setTimeout(done, 10));
  }
  assert.ok(named, 'name set while the send is still pending');
  assert.equal(events().some(event => event.kind === 'turnCompleted'), false,
    'main turn has not reached its terminal yet');
  const interaction = events().find(event => event.kind === 'interactionRequested');
  assert.ok(interaction, 'approval still holding the turn open');
  await codexRespondInteractionPersistent({ channelId: 'early-title', rpcId: interaction.payload.rpcId,
    result: { decision: 'accept' } });
  const result = await sendPromise;
  assert.equal(result.outcome, 'completed');
});

test('an immediate retry after failed bootstrap still names the opening thread', async (context) => {
  const data = { channelId: 'title-bootstrap-retry', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('title-bootstrap-retry'), message: '修复命令卡片' };
  let attempts = 0;
  const dependencies = { titleDependencies: {
    enabled: async () => { attempts += 1; return true; }, readCustomTitle: async () => null,
  } };
  await codexPreconnectPersistent(data);
  // Freeze the old polling timer so retrying before it wakes is deterministic.
  context.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    assert.equal((await codexSendPersistent(data, dependencies)).outcome, 'failed');
    assert.equal((await codexSendPersistent(data, dependencies)).outcome, 'completed');
    context.mock.timers.tick(25);
  } finally {
    context.mock.timers.reset();
  }
  const deadline = Date.now() + 2000;
  while (!codexEvents().some(event => event.kind === 'threadNameUpdated') && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 10));
  }
  const names = codexEvents().filter(event => event.kind === 'threadNameUpdated');
  assert.equal(attempts, 1, 'the successful retry must get one title attempt');
  assert.ok(names.length > 0, 'the generated title must be saved');
  assert.equal(names[0].payload.threadName, '修复命令卡片');
});

test('a queued opening send can claim the title after the preceding bootstrap fails', async () => {
  const data = { channelId: 'queued-title-retry', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('title-bootstrap-retry'), message: '修复命令卡片' };
  let attempts = 0;
  const dependencies = { titleDependencies: {
    enabled: async () => { attempts += 1; return true; }, readCustomTitle: async () => null,
  } };
  const first = codexSendPersistent(data, dependencies);
  const second = codexSendPersistent(data, dependencies);
  assert.equal((await first).outcome, 'failed');
  assert.equal((await second).outcome, 'completed');
  const deadline = Date.now() + 2000;
  while (!codexEvents().some(event => event.kind === 'threadNameUpdated') && Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 10));
  }
  assert.equal(attempts, 1);
  assert.equal(codexEvents().find(event => event.kind === 'threadNameUpdated')?.payload.threadName, '修复命令卡片');
});

test('a delayed title check cannot revive a crashed conversation runtime', async () => {
  const data = { channelId: 'title-after-crash', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('disconnect-mid-turn'), message: 'inspect the failure' };
  let releaseCheck;
  let checked = false;
  const enabled = new Promise(resolveCheck => { releaseCheck = resolveCheck; });
  try {
    const result = await codexSendPersistent(data, { titleDependencies: {
      enabled: () => { checked = true; return enabled; }, readCustomTitle: async () => null,
    } });
    assert.equal(result.outcome, 'failed');
    assert.ok(checked, 'the title check began before the native child failed');
    assert.equal(getCodexRuntimeSnapshot().sessions[0].state, 'failed');
    releaseCheck(true);
    await new Promise(done => setImmediate(done));
    const snapshot = getCodexRuntimeSnapshot().sessions[0];
    assert.equal(snapshot.state, 'failed', 'optional naming must leave recovery to the next user operation');
    assert.equal(snapshot.runtimeGeneration, 1);
  } finally {
    releaseCheck(false);
  }
});

test('an authoritative completed plan remains executable and rejects substituted text', async () => {
  const data = { channelId: 'completed-plan', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('native-items'),
    message: 'plan a change', clientMessageId: 'plan-first' };
  await codexSendPersistent(data);
  const event = codexEvents().find(entry => entry.kind === 'planUpdated' && entry.payload.authoritative);
  const execution = { ...data, threadId: event.threadId, planItemId: event.payload.item.id,
    planText: event.payload.item.text };
  await assert.rejects(codexExecutePlanPersistent({ ...execution, planText: 'substituted body' }), /stale|changed/i);
  assert.equal(codexEvents().filter(entry => entry.kind === 'turnStarted').length, 1);
  assert.equal((await codexExecutePlanPersistent(execution)).outcome, 'completed');
  assert.equal(codexEvents().filter(entry => entry.kind === 'turnStarted').length, 2);
});

test('the edit-only response reads every native page even when an older webview requests full hydration', async () => {
  const result = await codexReadThreadPersistent({ channelId: 'whole-session', cwd: testCwd,
    threadId: 'whole-session', codexCommandPrefix: peerCommandPrefix('whole-session-edits'),
    params: { includeTurns: true, fileChangesOnly: true } });
  assert.deepEqual(result.thread, { id: 'whole-session' });
  assert.equal(result.fileChangeMessages.length, 40);
  assert.equal(result.fileChangeMessages[0].codexTurnId, 'turn-0');
  assert.equal(result.fileChangeMessages.at(-1).codexTurnId, 'turn-39');
  assert.equal(JSON.stringify(result).includes('large output'), false);
  assert.equal(codexEvents().some(event => event.kind === 'nativeWarning'), false);
});

test('executing a plan rechecks its native body and the latest turn before dispatch', async () => {
  for (const scenario of ['native-plan-replaced', 'native-plan-superseded']) {
    const data = { channelId: scenario, cwd: testCwd, codexCommandPrefix: peerCommandPrefix(scenario),
      message: 'review plan', clientMessageId: `${scenario}-first` };
    await codexSendPersistent(data);
    const events = () => codexEvents().filter(entry => entry.channelId === scenario);
    const plan = events().find(entry => entry.kind === 'planUpdated' && entry.payload.authoritative);
    await assert.rejects(codexExecutePlanPersistent({ ...data, threadId: plan.threadId,
      planItemId: plan.payload.item.id, planText: plan.payload.item.text }), /changed|stale/i);
    assert.equal(events().filter(entry => entry.kind === 'turnStarted').length, 1);
  }
});

test('project history includes descendants and drive aliases without crossing a directory boundary', () => {
  const threads = [{ cwd: 'C:\\Project\\Repo' }, { cwd: 'c:/project/repo/packages' },
    { cwd: 'C:/Project/Repository' }, { cwd: '/linux/Repo' }, { cwd: '/linux/repo' }];
  assert.deepEqual(filterCodexProjectThreads(threads, ['C:/PROJECT/REPO/', '/linux/Repo']), [threads[0], threads[1], threads[3]]);
  assert.deepEqual(filterCodexProjectThreads(threads, '/linux/repo'), [threads[4]]);
});

test('project history hides guardian review sources without hiding user reviews or names', () => {
  const threads = [
    { id: 'user', cwd: testCwd, name: 'Guardian review', source: 'appServer' },
    { id: 'review', cwd: testCwd, source: { subagent: 'review' } },
    { id: 'old-guardian', cwd: testCwd, source: { subagent: { other: 'guardian' } } },
    { id: 'internal-guardian', cwd: testCwd, source: { internal: 'guardian' } },
    { id: 'thread-source', cwd: testCwd, threadSource: 'guardian_review' },
    { id: 'legacy-thread-source', cwd: testCwd, thread_source: 'guardian_review' },
  ];
  assert.deepEqual(filterCodexProjectThreads(threads, testCwd).map(thread => thread.id), ['user', 'review']);
  assert.deepEqual(filterCodexProjectThreads(threads, null).map(thread => thread.id), ['user', 'review']);
});

test('native message counts use the read-only host without claiming a thread writer', async () => {
  const data = { channelId: 'history-count', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  assert.deepEqual(await codexCountThreadMessagesPersistent(data), { threadId: data.threadId, messageCount: 5 });
  assert.deepEqual(await codexCountThreadMessagesPersistent(data), { threadId: data.threadId, messageCount: 5 });
  assert.equal(getCodexRuntimeSnapshot().sessions[0].rootThreadId, null);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].busy, false);
  assert.equal(codexEvents().some(event => event.kind === 'turnStarted'), false);
});

test('native message counts cannot survive a change of runtime storage or CLI', async () => {
  const data = { channelId: 'history-count-config', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  assert.equal((await codexCountThreadMessagesPersistent(data)).messageCount, 5);
  // The same native id/revision can exist in another CODEX_HOME or reader runtime.
  assert.equal((await codexCountThreadMessagesPersistent({ ...data,
    codexCommandPrefix: peerCommandPrefix('native-items') })).messageCount, 1);
});

test('resetting a native runtime retires its message-count cache before the next read', async () => {
  const data = { channelId: 'history-count-reset', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  assert.equal((await codexCountThreadMessagesPersistent(data)).messageCount, 5);
  await codexResetRuntimePersistent(data);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].state, 'stopped');
  assert.equal((await codexCountThreadMessagesPersistent(data)).messageCount, 5);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].state, 'ready', 'the fresh count must traverse native history again');
});

test('parallel counts share a fresh reader while its runtime is starting or restarting', async () => {
  const data = { channelId: 'history-count-parallel', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  for (const [scenario, expected] of [['early-notification', 5], ['native-items', 1]]) {
    const responses = await Promise.all(['first', 'second', 'third', 'fourth'].map(threadId =>
      codexCountThreadMessagesPersistent({ ...data, threadId, codexCommandPrefix: peerCommandPrefix(scenario) })));
    assert.deepEqual(responses.map(response => response.messageCount), [expected, expected, expected, expected]);
  }
  assert.equal(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration, 2);
});

test('a cold restart cannot reuse counts cached by a crashed native reader', async () => {
  const data = { channelId: 'history-count-crash', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('disconnect-mid-turn'), params: { updatedAt: 1 } };
  assert.equal((await codexCountThreadMessagesPersistent(data)).messageCount, 5);
  const generation = getCodexRuntimeSnapshot().sessions[0].runtimeGeneration;
  const result = await codexSendPersistent({ ...data, message: 'crash the fixture peer' },
    { titleDependencies: { enabled: async () => false } });
  assert.equal(result.outcome, 'failed');
  assert.equal((await codexCountThreadMessagesPersistent(data)).messageCount, 5);
  assert.ok(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration > generation);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].state, 'ready');
});

test('an in-flight count cannot join pages from different native runtimes', async () => {
  const data = { channelId: 'history-count-race', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  const originalRead = CodexAppServerService.prototype.readOnly;
  let announceRead;
  let releaseRead;
  const readStarted = new Promise(resolve => { announceRead = resolve; });
  const continueRead = new Promise(resolve => { releaseRead = resolve; });
  let pauseFirstRead = true;
  CodexAppServerService.prototype.readOnly = async function (method, params) {
    const response = await originalRead.call(this, method, params);
    if (pauseFirstRead) {
      pauseFirstRead = false;
      announceRead();
      await continueRead;
    }
    return response;
  };
  try {
    const obsolete = assert.rejects(codexCountThreadMessagesPersistent(data), /runtime changed/);
    await readStarted;
    assert.equal((await codexCountThreadMessagesPersistent({ ...data,
      codexCommandPrefix: peerCommandPrefix('native-items') })).messageCount, 1);
    releaseRead();
    await obsolete;
  } finally {
    releaseRead();
    CodexAppServerService.prototype.readOnly = originalRead;
  }
});

test('a reset or released runtime is never resurrected by an in-flight count', async () => {
  const data = { channelId: 'history-count-resurrect', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  const originalRead = CodexAppServerService.prototype.readOnly;
  const originalEnsureRuntime = CodexAppServerService.prototype.ensureRuntime;
  let announceRead;
  let releaseRead;
  const readStarted = new Promise(resolve => { announceRead = resolve; });
  const continueRead = new Promise(resolve => { releaseRead = resolve; });
  let pauseFirstRead = true;
  let runtimeResurrected = false;
  CodexAppServerService.prototype.readOnly = async function (method, params) {
    const response = await originalRead.call(this, method, params);
    if (pauseFirstRead) {
      pauseFirstRead = false;
      announceRead();
      await continueRead;
    }
    return response;
  };
  CodexAppServerService.prototype.ensureRuntime = async function (...args) {
    if (runtimeResurrected) throw new Error('ensureRuntime must not run for a retired runtime');
    return await originalEnsureRuntime.apply(this, args);
  };
  try {
    const obsolete = assert.rejects(codexCountThreadMessagesPersistent(data), /runtime changed/);
    await readStarted;
    await codexResetRuntimePersistent({ ...data, dispose: true });
    runtimeResurrected = true;
    releaseRead();
    await obsolete;
    assert.equal(getCodexRuntimeSnapshot().sessions.length, 0);
  } finally {
    releaseRead();
    CodexAppServerService.prototype.readOnly = originalRead;
    CodexAppServerService.prototype.ensureRuntime = originalEnsureRuntime;
  }
});

test('shutdown retires a count paused after its cold start without resurrecting an untracked runtime', async () => {
  const data = { channelId: 'history-count-shutdown', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  const originalEnsureRuntime = CodexAppServerService.prototype.ensureRuntime;
  let announceStart;
  let releaseStart;
  let service;
  let pauseFirstStart = true;
  let retiring = false;
  let resurrected = false;
  const startReady = new Promise(resolve => { announceStart = resolve; });
  const continueStart = new Promise(resolve => { releaseStart = resolve; });
  CodexAppServerService.prototype.ensureRuntime = async function (...args) {
    if (retiring) {
      resurrected = true;
      throw new Error('ensureRuntime must not run for a retired runtime');
    }
    await originalEnsureRuntime.apply(this, args);
    if (pauseFirstStart) {
      pauseFirstStart = false;
      service = this;
      announceStart();
      await continueStart;
    }
  };
  try {
    const obsolete = assert.rejects(codexCountThreadMessagesPersistent(data), /runtime changed/);
    await startReady;
    await codexShutdownPersistentRuntimes();
    retiring = true;
    releaseStart();
    await obsolete;
    assert.equal(resurrected, false, 'the removed session must not start another native child');
    assert.equal(getCodexRuntimeSnapshot().sessions.length, 0);
  } finally {
    releaseStart();
    CodexAppServerService.prototype.ensureRuntime = originalEnsureRuntime;
    await service?.resetRuntime({ reason: 'test-cleanup' });
  }
});

test('a release drain never answers a late count by cold-starting its retired runtime', async () => {
  const data = { channelId: 'history-count-release-drain', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: { updatedAt: 1 } };
  assert.equal((await codexCountThreadMessagesPersistent(data)).messageCount, 5);
  const originalResetRuntime = CodexAppServerService.prototype.resetRuntime;
  const originalEnsureRuntime = CodexAppServerService.prototype.ensureRuntime;
  let announceDrain;
  let releaseDrain;
  const drainStarted = new Promise(resolve => { announceDrain = resolve; });
  const continueDrain = new Promise(resolve => { releaseDrain = resolve; });
  let retiring = false;
  CodexAppServerService.prototype.resetRuntime = async function (...args) {
    announceDrain();
    await continueDrain;
    return await originalResetRuntime.apply(this, args);
  };
  CodexAppServerService.prototype.ensureRuntime = async function (...args) {
    if (retiring) throw new Error('ensureRuntime must not run for a retiring runtime');
    return await originalEnsureRuntime.apply(this, args);
  };
  try {
    const releasing = codexReleaseThreadPersistent(data);
    await drainStarted;
    retiring = true;
    await assert.rejects(codexCountThreadMessagesPersistent(data), /runtime changed/);
    releaseDrain();
    await releasing;
    assert.equal(getCodexRuntimeSnapshot().sessions.length, 0,
      'the released session must stay released with no resurrected runtime');
  } finally {
    releaseDrain();
    CodexAppServerService.prototype.resetRuntime = originalResetRuntime;
    CodexAppServerService.prototype.ensureRuntime = originalEnsureRuntime;
  }
});

for (const operation of [
  { name: 'count', read: codexCountThreadMessagesPersistent, params: { updatedAt: 1 } },
  { name: 'edit ledger', read: codexReadThreadPersistent, params: { fileChangesOnly: true } },
]) test(`an in-flight ${operation.name} fails instead of paging a runtime that a release retired`, async () => {
  const data = { channelId: 'history-count-release-race', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'), params: operation.params };
  const originalRead = CodexAppServerService.prototype.readOnly;
  const originalEnsureRuntime = CodexAppServerService.prototype.ensureRuntime;
  let announceRead;
  let releaseRead;
  const readStarted = new Promise(resolve => { announceRead = resolve; });
  const continueRead = new Promise(resolve => { releaseRead = resolve; });
  let pauseFirstRead = true;
  let runtimeResurrected = false;
  CodexAppServerService.prototype.readOnly = async function (method, params) {
    const response = await originalRead.call(this, method, params);
    if (pauseFirstRead) {
      pauseFirstRead = false;
      announceRead();
      await continueRead;
    }
    return response;
  };
  CodexAppServerService.prototype.ensureRuntime = async function (...args) {
    if (runtimeResurrected) throw new Error('ensureRuntime must not run for a retired runtime');
    return await originalEnsureRuntime.apply(this, args);
  };
  try {
    // The paused read belongs to the only traversal this session ever issues, so no
    // warm cache can satisfy it; the release below must retire its runtime.
    const obsolete = assert.rejects(operation.read(data), /runtime changed/);
    await readStarted;
    await codexReleaseThreadPersistent(data);
    runtimeResurrected = true;
    releaseRead();
    await obsolete;
    assert.equal(getCodexRuntimeSnapshot().sessions.length, 0,
      'the released session must stay released with no resurrected runtime');
  } finally {
    releaseRead();
    CodexAppServerService.prototype.readOnly = originalRead;
    CodexAppServerService.prototype.ensureRuntime = originalEnsureRuntime;
  }
});

function peerCommandPrefix(scenario) {
  return [process.execPath, peerScript, '--scenario', scenario];
}

test('a refused idle deletion keeps the persistent owner and its question answerable', async () => {
  const data = { channelId: 'idle-delete-active-owner', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'), message: 'keep this turn alive' };
  const sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
  let request;
  const deadline = Date.now() + 5000;
  while (!request && Date.now() < deadline) {
    request = codexEvents().find(event => event.channelId === data.channelId && event.kind === 'interactionRequested');
    if (!request) await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.ok(request, 'native question reached the persistent channel');
  const before = getCodexRuntimeSnapshot().sessions[0];
  assert.ok(before);
  await assert.rejects(codexReleaseThreadPersistent({ ...data, threadId: request.threadId, onlyIfIdle: true }),
    { code: 'SESSION_RUNNING' });
  const after = getCodexRuntimeSnapshot().sessions[0];
  assert.ok(after, 'a busy refusal must not retire the registered owner');
  assert.equal(after.sessionKey, before.sessionKey);
  assert.equal(after.runtimePid, before.runtimePid);
  assert.equal(after.runtimeGeneration, before.runtimeGeneration);
  const response = await codexRespondInteractionPersistent({ ...data, rpcId: request.payload.rpcId,
    result: { decision: 'accept' } });
  assert.equal(response.replied, true);
  assert.equal((await sending).outcome, 'completed');
  await codexReleaseThreadPersistent({ ...data, threadId: request.threadId, onlyIfIdle: true });
  assert.equal(getCodexRuntimeSnapshot().sessionCount, 0);
});

function codexEvents() {
  return processLevelLines
    .flatMap((line) => line.split('\n'))
    .filter((line) => line.trim().startsWith('{'))
    .map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    })
    .filter((obj) => obj?.event === 'codex_event');
}

test('steer and capability commands route to the service registered by codex.send', async () => {
  const data = { channelId: 'steer-routing', sessionEpoch: 'epoch-routing', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'), message: 'hello' };
  const originalSteer = CodexAppServerService.prototype.steerActiveTurn;
  const originalCanSteer = CodexAppServerService.prototype.canSteerActiveTurn;
  const calls = [];
  CodexAppServerService.prototype.steerActiveTurn = async function (call) {
    calls.push(call);
    return { steerUuid: call.steerUuid, threadId: 'thread-routed', turnId: 'turn-routed' };
  };
  CodexAppServerService.prototype.canSteerActiveTurn = function () { return true; };
  try {
    await codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    assert.equal(codexGetCapabilities(data).steer, true);
    const result = await codexSteerPersistent({ ...data, steerId: 'steer-routed-1',
      message: 'Use B', sessionId: 'session-routed', threadId: 'session-routed', turnId: 'turn-routed' });
    assert.equal(result.accepted, true);
    assert.equal(result.steerUuid, 'steer-routed-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].steerUuid, 'steer-routed-1');
    assert.equal(calls[0].sessionId, 'session-routed');
  } finally {
    CodexAppServerService.prototype.steerActiveTurn = originalSteer;
    CodexAppServerService.prototype.canSteerActiveTurn = originalCanSteer;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('a steer refusal names the outcome the host can act on', async () => {
  // The webview localizes the refusal reason, so it must be an outcome name
  // and never an internal error code.
  await assert.rejects(codexSteerPersistent({ channelId: 'steer-missing-runtime', sessionEpoch: 'epoch-missing',
    cwd: testCwd, message: 'Use B' }), { code: 'runtime_closed' });

  const data = { channelId: 'steer-no-turn', sessionEpoch: 'epoch-no-turn', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'), message: 'hello' };
  const originalSteer = CodexAppServerService.prototype.steerActiveTurn;
  const originalCanSteer = CodexAppServerService.prototype.canSteerActiveTurn;
  CodexAppServerService.prototype.steerActiveTurn = async () => null;
  CodexAppServerService.prototype.canSteerActiveTurn = function () { return true; };
  try {
    await codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    await assert.rejects(codexSteerPersistent({ ...data, steerId: 'steer-no-turn-1', message: 'Use B' }),
      { code: 'no_active_turn' });
  } finally {
    CodexAppServerService.prototype.steerActiveTurn = originalSteer;
    CodexAppServerService.prototype.canSteerActiveTurn = originalCanSteer;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test.afterEach(async () => {
  await codexShutdownPersistentRuntimes();
  processLevelLines.length = 0;
});

test('codex.send reaches the native terminal and markers carry operation identity', async () => {
  const markerLines = [];
  const originalLog = console.log;
  console.log = (...args) => markerLines.push(args.join(' '));
  try {
    const result = await codexSendPersistent({
      channelId: 'ch-marker',
      cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('early-notification'),
      message: 'hello peer',
      clientMessageId: 'cm-marker-1',
    });
    assert.equal(result.outcome, 'completed');
    assert.ok(markerLines.some((line) => line.startsWith('[MESSAGE_START]')),
      'MESSAGE_START marker emitted for the request envelope');
    assert.ok(markerLines.some((line) => line.startsWith('[MESSAGE_END]')
      && line.includes('"clientOperationId"')),
      'MESSAGE_END marker carries the operation identity');
  } finally {
    console.log = originalLog;
  }
});

test('codex_event envelopes carry session identity, not activeRequestId wrapping', async () => {
  await codexSendPersistent({
    channelId: 'ch-events',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'),
    message: 'hello',
    clientMessageId: 'cm-events-1',
    sessionEpoch: '9',
  });
  const events = codexEvents();
  const turnStarted = events.find((event) => event.kind === 'turnStarted');
  assert.ok(turnStarted, 'turnStarted surfaced as a process-level codex_event');
  assert.equal(turnStarted.type, 'daemon');
  assert.equal(turnStarted.provider, 'codex');
  assert.equal(turnStarted.sessionEpoch, '9');
  assert.ok(turnStarted.threadId, 'real thread identity present');
  // The envelope must not carry a request-wrapping `id` or `line` field.
  assert.equal(turnStarted.id, undefined);
  assert.equal(turnStarted.line, undefined);
});

test('interaction reply bypasses the pending send and reaches the peer', async () => {
  const sendPromise = codexSendPersistent({
    channelId: 'ch-bypass',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
    message: 'needs approval',
    clientMessageId: 'cm-bypass-1',
  });

  // Wait for the interaction request to surface.
  let interaction = null;
  for (let i = 0; i < 200 && !interaction; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    interaction = codexEvents().find((event) => event.kind === 'interactionRequested');
  }
  assert.ok(interaction, 'approval surfaced while the send is still pending');
  assert.equal(typeof interaction.payload.rpcId, 'number');

  // The reply must flow immediately (this is the R1 deadlock guard).
  await codexRespondInteractionPersistent({
    channelId: 'ch-bypass',
    rpcId: interaction.payload.rpcId,
    result: { decision: 'accept' },
  });

  const result = await sendPromise;
  assert.equal(result.outcome, 'completed');
});

test('a reply Codex is no longer waiting for is reported apart from a correctable one', async () => {
  const channelId = 'ch-reply-outcomes';
  const sendPromise = codexSendPersistent({
    channelId,
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
    message: 'needs approval',
    clientMessageId: 'cm-reply-outcomes-1',
  });
  let interaction = null;
  for (let i = 0; i < 200 && !interaction; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    interaction = codexEvents().find((event) => event.kind === 'interactionRequested'
      && event.channelId === channelId);
  }
  assert.ok(interaction, 'approval surfaced while the send is still pending');
  const reply = (result) => codexRespondInteractionPersistent({
    channelId, rpcId: interaction.payload.rpcId, result,
  });

  // A malformed answer leaves the native request open for a corrected one.
  await assert.rejects(reply([]), { code: 'INVALID_INTERACTION_RESULT' });
  await reply({ decision: 'accept' });
  // The request is answered: a second answer can never be delivered again.
  await assert.rejects(reply({ decision: 'decline' }), { code: 'INTERACTION_NOT_PENDING' });

  assert.equal((await sendPromise).outcome, 'completed');
});

test('a reply for a session without a runtime is not retryable', async () => {
  await assert.rejects(codexRespondInteractionPersistent({
    channelId: 'ch-no-runtime', cwd: testCwd, rpcId: 7, result: { decision: 'accept' },
  }), { code: 'INTERACTION_NOT_PENDING' });
});

test('abortTurn stops the active operation without queueing', async () => {
  const sendPromise = codexSendPersistent({
    channelId: 'ch-abort',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
    message: 'stop me',
    clientMessageId: 'cm-abort-1',
  });
  let interaction = null;
  for (let i = 0; i < 200 && !interaction; i += 1) {
    await new Promise((r) => setTimeout(r, 20));
    interaction = codexEvents().find((event) => event.kind === 'interactionRequested');
  }
  assert.ok(interaction, 'turn active (approval open)');

  const abortResult = await codexAbortTurnPersistent({
    channelId: 'ch-abort',
    cwd: testCwd,
  });
  assert.equal(abortResult.stopped, true);

  const result = await sendPromise;
  assert.equal(result.outcome, 'interrupted');
});

test('runtime snapshot and shutdown drain all sessions', async () => {
  await codexPreconnectPersistent({
    channelId: 'ch-snap',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'),
  });
  const snapshot = getCodexRuntimeSnapshot();
  assert.equal(snapshot.sessionCount, 1);
  assert.equal(snapshot.sessions[0].state, 'ready');
  assert(snapshot.sessions[0].runtimePid > 0);
  const ready = codexEvents().findLast(event => event.kind === 'runtimeStateChanged' && event.payload.state === 'ready');
  assert.equal(ready.payload.runtimePid, snapshot.sessions[0].runtimePid);
  assert.equal(ready.channelId, 'ch-snap');

  const shutdown = await codexShutdownPersistentRuntimes();
  assert.equal(shutdown.shutDown, 1);
  assert.equal(getCodexRuntimeSnapshot().sessionCount, 0);
});

test('resetRuntime drains and disposes the session entry', async () => {
  await codexPreconnectPersistent({
    channelId: 'ch-reset',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'),
  });
  const result = await codexResetRuntimePersistent({
    channelId: 'ch-reset',
    cwd: testCwd,
    dispose: true,
  });
  assert.equal(result.reset, true);
  assert.equal(getCodexRuntimeSnapshot().sessionCount, 0);
});

test('pages holding only other projects advance the native cursor', async () => {
  const original = CodexAppServerService.prototype.readOnly;
  const cursors = [];
  CodexAppServerService.prototype.readOnly = async (method, params) => {
    cursors.push(params.cursor);
    return params.cursor === 'mine'
      ? { data: [{ id: 'here', cwd: testCwd }], nextCursor: null }
      : { data: [{ id: 'elsewhere', cwd: join(testCwd, '..', 'other-project') }], nextCursor: 'mine' };
  };
  try {
    const result = await codexListThreadsPersistent({ channelId: 'other-project-page', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('early-notification'), params: { projectPath: testCwd } }, { loadFavorites: () => ({}) });
    assert.deepEqual(result.data.map(thread => thread.id), ['here']);
    assert.equal(result.nextCursor, null);
    assert.deepEqual(cursors, [undefined, 'mine']);
  } finally {
    CodexAppServerService.prototype.readOnly = original;
  }
});

test('deleted rollout index rows stay absent after reopening history', async () => {
  const original = CodexAppServerService.prototype.readOnly;
  const path = join(testCwd, 'deleted-rollout.jsonl');
  const thread = { id: 'deleted-rollout', cwd: testCwd, path };
  writeFileSync(path, '{}');
  CodexAppServerService.prototype.readOnly = async () => ({ data: [thread], nextCursor: null });
  try {
    const data = { channelId: 'deleted-rollout', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('early-notification'), params: { projectPath: [] } };
    assert.equal((await codexListThreadsPersistent(data, { loadFavorites: () => ({}) })).data.length, 1);
    unlinkSync(path);
    assert.deepEqual((await codexListThreadsPersistent(data, { loadFavorites: () => ({}) })).data, []);
    assert.deepEqual((await codexListThreadsPersistent(data, { loadFavorites: () => ({}) })).data, []);
  } finally {
    CodexAppServerService.prototype.readOnly = original;
  }
});

test('stale-only pages advance the native cursor and cursor cycles terminate', async () => {
  const original = CodexAppServerService.prototype.readOnly;
  for (const cycle of [false, true]) {
    const cursors = [];
    CodexAppServerService.prototype.readOnly = async (method, params) => {
      assert.equal(method, 'thread/list');
      cursors.push(params.cursor);
      return params.cursor === 'next' && !cycle
        ? { data: [{ id: 'exists', cwd: testCwd }], nextCursor: 'last' }
        : { data: [{ id: 'missing', path: join(testCwd, 'missing.jsonl') }], nextCursor: 'next' };
    };
    try {
      const result = await codexListThreadsPersistent({ channelId: `stale-page-${cycle}`, cwd: testCwd,
        codexCommandPrefix: peerCommandPrefix('early-notification'), params: { projectPath: [] } }, { loadFavorites: () => ({}) });
      assert.deepEqual(result.data.map(thread => thread.id), cycle ? [] : ['exists']);
      assert.equal(result.nextCursor, cycle ? 'next' : 'last');
      assert.deepEqual(cursors, [undefined, 'next']);
    } finally {
      CodexAppServerService.prototype.readOnly = original;
    }
  }
});

test('a warm favorite catalog cannot restore a deleted rollout after upstream history filtering', async () => {
  const original = CodexAppServerService.prototype.readOnly;
  const path = join(testCwd, 'cached-favorite-deleted.jsonl');
  const thread = { id: 'cached-favorite-deleted', cwd: testCwd, path };
  writeFileSync(path, '{}');
  CodexAppServerService.prototype.readOnly = async method => {
    assert.equal(method, 'thread/list', 'favorite metadata never resumes or reads individual threads');
    return { data: [thread], nextCursor: null };
  };
  try {
    const data = { channelId: 'cached-favorite-deleted', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('early-notification'), params: { projectPath: [] } };
    const dependencies = { loadFavorites: () => ({ [thread.id]: { favoritedAt: 1 }, unknown: {} }) };
    assert.equal((await codexListThreadsPersistent(data, dependencies)).data[0].isFavorited, true);
    unlinkSync(path);
    assert.deepEqual((await codexListThreadsPersistent(data, dependencies)).data, []);
    assert.deepEqual((await codexListThreadsPersistent(data, dependencies)).data, []);
  } finally {
    CodexAppServerService.prototype.readOnly = original;
  }
});

test('skipping stale first pages still resolves off-page favorites only for the first request', async () => {
  const original = CodexAppServerService.prototype.readOnly;
  const cursors = [];
  CodexAppServerService.prototype.readOnly = async (method, params) => {
    assert.equal(method, 'thread/list');
    cursors.push(params.cursor);
    if (params.cursor === 'favorites') return { data: [{ id: 'off-page', cwd: testCwd }], nextCursor: null };
    if (params.cursor === 'valid') return { data: [{ id: 'ordinary', cwd: testCwd }], nextCursor: 'favorites' };
    return { data: [{ id: 'stale', path: join(testCwd, 'never-created-rollout.jsonl') }], nextCursor: 'valid' };
  };
  try {
    const data = { channelId: 'stale-first-favorites', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('early-notification'), params: { projectPath: [] } };
    const dependencies = { loadFavorites: () => ({ 'off-page': { favoritedAt: 1 } }) };
    const first = await codexListThreadsPersistent(data, dependencies);
    assert.deepEqual(first.data.map(row => row.id), ['off-page', 'ordinary']);
    assert.equal(first.data[0].isFavorited, true);
    assert.deepEqual(cursors, [undefined, 'valid', 'favorites']);
    const page = await codexListThreadsPersistent({ ...data, params: { ...data.params, cursor: 'valid' } }, dependencies);
    assert.deepEqual(page.data.map(row => row.id), ['ordinary']);
    assert.deepEqual(cursors, [undefined, 'valid', 'favorites', 'valid']);
  } finally {
    CodexAppServerService.prototype.readOnly = original;
  }
});


test('supplemental favorite page failures preserve a successfully loaded native first page', async () => {
  const original = CodexAppServerService.prototype.readOnly;
  const cursors = [];
  CodexAppServerService.prototype.readOnly = async (method, params) => {
    assert.equal(method, 'thread/list');
    cursors.push(params.cursor);
    if (params.cursor) throw new Error('supplemental list failure');
    return { data: [{ id: 'first-page', cwd: testCwd }], nextCursor: 'failed-page' };
  };
  try {
    const result = await codexListThreadsPersistent({ channelId: 'favorite-page-failure', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('early-notification'), params: { projectPath: [] } },
    { loadFavorites: () => ({ unknown: {} }) });
    assert.deepEqual(result.data.map(row => row.id), ['first-page']);
    assert.equal(result.nextCursor, 'failed-page');
    assert.deepEqual(cursors, [undefined, 'failed-page']);
  } finally {
    CodexAppServerService.prototype.readOnly = original;
  }
});

test('large native history pages shrink by byte budget without skipping turns', { timeout: 20_000 }, async () => {
  const data = {
    channelId: 'large-history-page', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('large-history'),
  };
  const seen = new Set();
  const deliveredIds = [];
  const pageOrders = [];
  let cursor = null;
  let pages = 0;
  try {
    while (pages < 10) {
      const page = await codexReadHistoryPagePersistent({ ...data, params: { limit: 30, cursor } });
      pages += 1;
      assert.ok(Buffer.byteLength(JSON.stringify(page), 'utf8') <= 6 * 1024 * 1024);
      const pageIds = [];
      for (const message of page.messages) {
        const itemId = message.raw?.codexItemId;
        assert.match(itemId, /^large-message-\d+$/);
        seen.add(itemId);
        deliveredIds.push(itemId);
        pageIds.push(itemId);
        assert.equal(message.raw.message.content[0].text.length, 144 * 1024);
      }
      pageOrders.push(pageIds);
      if (page.complete) break;
      assert.equal(typeof page.cursor, 'string');
      cursor = page.cursor;
    }
    assert.equal(seen.size, 30, 'every turn is delivered exactly once across pages');
    assert.equal(deliveredIds.length, 30, 'no duplicate messages are delivered across pages');
    for (const pageIds of pageOrders) {
      const sorted = [...pageIds].sort((left, right) =>
        Number(left.slice('large-message-'.length)) - Number(right.slice('large-message-'.length)));
      assert.deepEqual(pageIds, sorted, 'each page keeps native chronological turn order');
    }
    assert.deepEqual(deliveredIds, [
      ...Array.from({ length: 15 }, (_, index) => `large-message-${15 + index}`),
      ...Array.from({ length: 15 }, (_, index) => `large-message-${index}`),
    ], 'newest page then older page, each covering its turns once');
    assert.ok(pages > 1, 'the oversized page was actually split');
  } finally {
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('an unpageable oversized history turn returns RESPONSE_TOO_LARGE', { timeout: 20_000 }, async () => {
  const data = {
    channelId: 'huge-single-history', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('huge-single-history'),
  };
  try {
    await assert.rejects(
      codexReadHistoryPagePersistent({ ...data, params: { limit: 30, cursor: null } }),
      error => error?.code === 'RESPONSE_TOO_LARGE' && /size limit/.test(error.message),
    );
  } finally {
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('concurrent history reads are bounded per session', { timeout: 15_000 }, async () => {
  const data = {
    channelId: 'bounded-history-concurrency', cwd: testCwd, threadId: 'th-test-root-0001',
    codexCommandPrefix: peerCommandPrefix('early-notification'),
  };
  try {
    const requests = Array.from({ length: 100 }, () =>
      codexReadHistoryPagePersistent({ ...data, params: { limit: 30, cursor: null } }));
    const results = await Promise.allSettled(requests);
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter(result => result.status === 'rejected');
    assert.equal(fulfilled.length, 36, 'four active plus thirty-two queued history reads are admitted');
    assert.equal(rejected.length, 64);
    assert.ok(rejected.every(result => result.reason?.code === 'OUTPUT_BACKPRESSURE'));
  } finally {
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('an undeliverable interaction request fails the native prompt instead of hanging', { timeout: 5_000 }, async () => {
  const original = process.stdout._safeWriteLine;
  let rejected = 0;
  process.stdout._safeWriteLine = (obj) => {
    if (obj?.type === 'daemon' && obj.event === 'codex_event' && obj.kind === 'interactionRequested') {
      rejected += 1;
      return { accepted: false, reason: 'line_too_large' };
    }
    return { accepted: true, queued: false };
  };
  const data = {
    channelId: 'undeliverable-interaction', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'), message: 'approve',
    clientMessageId: 'cm-undeliverable',
  };
  try {
    const result = await codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    assert.equal(result.outcome, 'completed');
    assert.equal(rejected, 1);
  } finally {
    resetProcessEventQueueForTests();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('a backpressured interaction request is retried and delivered after drain', { timeout: 10_000 }, async () => {
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  let buffered = 0;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => buffered,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const data = {
    channelId: 'backpressured-interaction-request',
    sessionEpoch: 'epoch-1',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
    message: 'approve after backpressure',
    clientMessageId: 'cm-backpressured-request',
    permissionMode: 'default',
  };
  const events = () => chunks.map(chunk => JSON.parse(chunk))
    .filter(event => event.type === 'daemon' && event.event === 'codex_event');
  let sending = null;
  try {
    buffered = 65 * 1024 * 1024;
    sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (events().some(event => event.kind === 'interactionRequested')) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(events().filter(event => event.kind === 'interactionRequested').length, 0,
      'the request waits while both output budgets are full');
    buffered = 0;
    process.stdout.emit('drain');
    let requested;
    for (let attempt = 0; attempt < 200; attempt += 1) {
      requested = events().find(event => event.channelId === data.channelId
        && event.kind === 'interactionRequested');
      if (requested) break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(requested, 'drain delivers the queued interaction request');
    const reply = await codexRespondInteractionPersistent({ ...data,
      rpcId: requested.payload.rpcId, result: { decision: 'accept' } });
    assert.equal(reply.replied, true);
    assert.equal((await sending).outcome, 'completed');
  } finally {
    if (sending) await sending.catch(() => {});
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('interaction prompts use the control reserve when the normal budget is full', { timeout: 10_000 }, async () => {
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  const buffered = 64 * 1024 * 1024;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => buffered,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const data = {
    channelId: 'interaction-control-reserve',
    sessionEpoch: 'epoch-1',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('stalled-approval'),
    message: 'approve at the budget boundary',
    clientMessageId: 'cm-control-reserve',
    permissionMode: 'default',
  };
  let sending = null;
  const events = () => chunks.map(chunk => JSON.parse(chunk))
    .filter(event => event.type === 'daemon' && event.event === 'codex_event');
  const waitFor = async (predicate, label) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const found = events().find(predicate);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  try {
    sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    const requested = await waitFor(event => event.channelId === data.channelId
      && event.kind === 'interactionRequested', 'interactionRequested');
    assert.ok(writer.getStats().rejectedItems > 0, 'normal-priority events are rejected at 64 MiB');
    const reply = await codexRespondInteractionPersistent({ ...data,
      rpcId: requested.payload.rpcId, result: { decision: 'accept' } });
    assert.equal(reply.replied, true);
    assert.equal((await sending).outcome, 'completed');
    const resolved = events().filter(event => event.channelId === data.channelId
      && event.kind === 'interactionResolved');
    assert.equal(resolved.length, 1, 'the resolution fits the control reserve without draining');
    assert.equal(resolved[0].payload.requestId, requested.payload.rpcId);
  } finally {
    if (sending) await sending.catch(() => {});
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('interactionResolved survives control-budget exhaustion and drain', { timeout: 10_000 }, async () => {
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  let buffered = 0;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => buffered,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const data = {
    channelId: 'interaction-resolved-backpressure',
    sessionEpoch: 'epoch-1',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('stalled-approval'),
    message: 'approve with output backpressure',
    clientMessageId: 'cm-interaction-resolved',
    permissionMode: 'default',
  };
  const events = () => chunks.map(chunk => JSON.parse(chunk))
    .filter(event => event.type === 'daemon' && event.event === 'codex_event');
  const waitFor = async (predicate, label) => {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const found = events().find(predicate);
      if (found) return found;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error(`timed out waiting for ${label}`);
  };
  let sending = null;
  try {
    sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    const requested = await waitFor(event => event.channelId === data.channelId
      && event.kind === 'interactionRequested', 'interactionRequested');
    buffered = 65 * 1024 * 1024;
    const reply = await codexRespondInteractionPersistent({ ...data,
      rpcId: requested.payload.rpcId, result: { decision: 'accept' } });
    assert.equal(reply.replied, true);
    const result = await sending;
    assert.equal(result.outcome, 'completed');
    const resolvedBeforeDrain = events().filter(event => event.channelId === data.channelId
      && event.kind === 'interactionResolved');
    assert.equal(resolvedBeforeDrain.length, 0, 'the resolved event waits while control capacity is full');

    buffered = 0;
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    const resolved = events().filter(event => event.channelId === data.channelId
      && event.kind === 'interactionResolved');
    assert.equal(resolved.length, 1, 'drain delivers interactionResolved exactly once');
    assert.equal(resolved[0].payload.requestId, requested.payload.rpcId);
    assert.equal(resolved[0].sessionEpoch, 'epoch-1');
    assert.equal(resolved[0].runtimeGeneration, requested.runtimeGeneration);
  } finally {
    if (sending) await sending.catch(() => {});
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('a queued interaction request is invalidated when the runtime resets', { timeout: 10_000 }, async () => {
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  let buffered = 65 * 1024 * 1024;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => buffered,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const data = {
    channelId: 'stale-request-reset',
    sessionEpoch: 'epoch-1',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
    message: 'approve before reset',
    clientMessageId: 'cm-stale-request',
    permissionMode: 'default',
  };
  let sending = null;
  try {
    sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    sending.catch(() => {});
    for (let attempt = 0; attempt < 200 && getProcessEventQueueStats().ordinaryPending < 1; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(getProcessEventQueueStats().ordinaryPending, 1, 'runtime1 approval is queued');
    await codexResetRuntimePersistent({ ...data, reason: 'test-reset' });
    await sending.catch(() => {});
    buffered = 0;
    process.stdout.emit('drain');
    await new Promise(resolve => setImmediate(resolve));
    const stale = chunks.map(chunk => JSON.parse(chunk))
      .filter(event => event.type === 'daemon' && event.event === 'codex_event'
        && event.kind === 'interactionRequested' && event.channelId === data.channelId);
    assert.equal(stale.length, 0, 'a stale approval must not be published after reset');
  } finally {
    if (sending) await sending.catch(() => {});
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('a stale queued interaction timeout cannot cancel a reused rpcId in the new runtime', { timeout: 10_000 }, async () => {
  setProcessEventMaxAgeForTests(1_200);
  const chunks = [];
  const stream = new EventEmitter();
  stream.write = (text, _encoding, callback) => {
    chunks.push(text);
    callback?.();
    return true;
  };
  let buffered = 65 * 1024 * 1024;
  const writer = new DaemonOutputWriter(stream, {
    write: stream.write,
    getWritableLength: () => buffered,
  });
  const original = process.stdout._safeWriteLine;
  process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
  const data = {
    channelId: 'stale-timeout-reuse',
    sessionEpoch: 'epoch-1',
    cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
    message: 'approve after reuse',
    clientMessageId: 'cm-reuse-1',
    permissionMode: 'default',
  };
  let send1 = null;
  let send2 = null;
  let send2Finished = false;
  const events = () => chunks.map(chunk => JSON.parse(chunk))
    .filter(event => event.type === 'daemon' && event.event === 'codex_event');
  try {
    send1 = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    send1.catch(() => {});
    for (let attempt = 0; attempt < 200 && getProcessEventQueueStats().ordinaryPending < 1; attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(getProcessEventQueueStats().ordinaryPending, 1, 'runtime1 approval is queued');
    await codexResetRuntimePersistent({ ...data, reason: 'test-reset' });
    await send1.catch(() => {});
    send2 = codexSendPersistent({ ...data, clientMessageId: 'cm-reuse-2' },
      { titleDependencies: { enabled: async () => false } });
    send2.then(() => { send2Finished = true; }, () => { send2Finished = true; });
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const session = getCodexRuntimeSnapshot().sessions.find(candidate =>
        candidate.sessionKey === `${data.channelId}::${data.sessionEpoch}`);
      if (session?.runtimeGeneration >= 2 && session.state === 'ready') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    await new Promise(resolve => setTimeout(resolve, 25));
    buffered = 0;
    let requested = null;
    for (let attempt = 0; attempt < 400 && !requested; attempt += 1) {
      requested = events().find(event => event.channelId === data.channelId
        && event.kind === 'interactionRequested') ?? null;
      if (!requested) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(requested, 'the new runtime approval is delivered after the stale event expires');
    assert.equal(requested.runtimeGeneration, 2);
    assert.equal(send2Finished, false, 'the new runtime approval must remain pending');
    const reply = await codexRespondInteractionPersistent({ ...data,
      rpcId: requested.payload.rpcId, result: { decision: 'accept' } });
    assert.equal(reply.replied, true);
    assert.equal((await send2).outcome, 'completed');
  } finally {
    if (send1) await send1.catch(() => {});
    if (send2) await send2.catch(() => {});
    resetProcessEventQueueForTests();
    writer.close();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('model/list only supplements a confirmed custom endpoint and never a partial page or another login', async () => {
  const req = {
    channelId: 'catalog-switch', authMode: 'cli_login', cwd: testCwd, codexHome: testCwd,
    codexCommandPrefix: peerCommandPrefix('reverse-approval'),
  };
  let reads = 0;
  const readModelsCache = home => {
    assert.equal(home, testCwd);
    reads++;
    return JSON.stringify({
      fetched_at: new Date().toISOString(),
      models: [{ slug: 'cache-only', visibility: 'list', supported_reasoning_levels: [{ effort: 'ultra' }] }],
    });
  };
  const list = async data => (await codexListModelsPersistent(data, { readModelsCache })).data;
  try {
    const original = await list(req);
    assert.deepEqual(original.map(row => row.id), ['test-model']);
    assert.deepEqual(await list({ ...req, baseUrl: 'https://api.openai.com/v1' }), original);
    const custom = { ...req, baseUrl: 'https://relay.invalid/v1' };
    assert.deepEqual(await list({ ...custom, params: { cursor: 'final-page' } }), original);
    assert.deepEqual(await list({ ...custom, cursor: 'final-page' }), original);
    assert.equal(reads, 0);
    const merged = await list({ channelId: req.channelId });
    assert.deepEqual(merged.map(row => row.id), ['cache-only', 'test-model']);
    assert.equal(merged[0].supportedReasoningEfforts, undefined);
    assert.deepEqual(await list({ ...req, baseUrl: null, providerRevision: 'new-account' }), original);
    assert.equal(reads, 1);
  } finally {
    await codexResetRuntimePersistent({ ...req, dispose: true });
  }
});

test('a reset retires a prompt accepted into the writer FIFO before the pipe drains', { timeout: 10000 }, async () => {
  const { Writable } = await import('node:stream');
  const received = [];
  let releaseFirst;
  const sink = new Writable({
    highWaterMark: 1024,
    write(chunk, _encoding, done) {
      const message = JSON.parse(chunk.toString('utf8'));
      if (message.probe) releaseFirst = done;
      else {
        received.push(message);
        done();
      }
    },
  });
  const writer = new DaemonOutputWriter(sink);
  const original = process.stdout._safeWriteLine;
  let prompt;
  process.stdout._safeWriteLine = (obj, options) => {
    const result = writer.writeObject(obj, options);
    if (obj.kind === 'interactionRequested') prompt = result;
    return result;
  };
  const data = {
    channelId: 'queued-prompt-reset', sessionEpoch: 'epoch-1', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('stalled-approval'),
    message: 'approval before reset', clientMessageId: 'queued-prompt', permissionMode: 'default',
  };
  try {
    assert.equal(writer.writeObject({ probe: 'x'.repeat(2048) }).buffered, true);
    const sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    for (let attempt = 0; !prompt && attempt < 200; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(prompt?.accepted, true);
    assert.equal(prompt?.queued, true);
    await codexResetRuntimePersistent(data);
    await sending;
    releaseFirst();
    releaseFirst = null;
    assert.equal(await writer.waitForIdle(2000), true);
    assert.ok(received.some(event => event.kind === 'runtimeReset'));
    assert.deepEqual(received.filter(event => event.kind === 'interactionRequested')
      .map(event => event.payload.rpcId), [], 'A retired prompt must not reach the pipe');
  } finally {
    releaseFirst?.();
    if (original === undefined) delete process.stdout._safeWriteLine;
    else process.stdout._safeWriteLine = original;
    await codexResetRuntimePersistent({ ...data, dispose: true });
    writer.close();
    sink.destroy();
    resetProcessEventQueueForTests();
  }
});

test('delivery boundary: a queued fifth history read cannot restart a disposed service',
  { timeout: 10_000 }, async t => {
    const data = { channelId: 'history-disposal', cwd: testCwd, threadId: 'th-test-root-0001',
      codexCommandPrefix: peerCommandPrefix('early-notification') };
    const ready = Promise.withResolvers();
    const unblock = Promise.withResolvers();
    let started = 0;
    t.mock.method(CodexAppServerService.prototype, 'readOnly', async method => {
      if (method === 'thread/read') {
        if (++started === 4) ready.resolve();
        await unblock.promise;
        return { thread: { id: data.threadId } };
      }
      return { data: [], nextCursor: null };
    });
    const results = Promise.allSettled(Array.from({ length: 5 }, () => codexReadHistoryPagePersistent(data)));
    try {
      await ready.promise;
      assert.equal(started, 4);
      await codexResetRuntimePersistent({ ...data, dispose: true });
      unblock.resolve();
      const settled = await results;
      assert.equal(settled[4].status, 'rejected', 'disposed reads must not run from the old gate');
      assert.equal(started, 4);
    } finally {
      unblock.resolve();
      await codexResetRuntimePersistent({ ...data, dispose: true });
    }
  });

test('delivery boundary: a folded Codex steer receipt survives pressure without a second steer',
  { timeout: 10_000 }, async t => {
    const data = { channelId: 'folded-pressure', sessionEpoch: 'epoch-1', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('steer-turn'), message: 'work', clientMessageId: 'folded-test' };
    const original = process.stdout._safeWriteLine;
    const events = [];
    let buffered = 0;
    const stream = new EventEmitter();
    stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
    const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
    const steer = t.mock.method(CodexAppServerService.prototype, 'steerActiveTurn');
    const attempted = Promise.withResolvers();
    process.stdout._safeWriteLine = (obj, options) => {
      const result = writer.writeObject(obj, options);
      if (obj.kind === 'steerResult') attempted.resolve(result);
      return result;
    };
    const sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
    try {
      const started = () => events.find(e => e.kind === 'turnStarted' && e.turnId);
      for (let i = 0; i < 300 && !started(); i++) await new Promise(resolve => setTimeout(resolve, 10));
      const turn = started();
      assert.ok(turn);
      buffered = 65 * 1024 * 1024;
      const result = await codexSteerPersistent({ ...data, steerId: 'use-b', message: 'Use B',
        sessionId: turn.threadId, threadId: turn.threadId, turnId: turn.turnId });
      assert.equal(result.accepted, true);
      await Promise.race([attempted.promise, sending]);
      buffered = 0;
      process.stdout.emit('drain');
      assert.equal((await sending).outcome, 'completed');
      process.stdout.emit('drain');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(steer.mock.callCount(), 1);
      const receipts = events.filter(e => e.kind === 'steerResult');
      assert.equal(receipts.length, 1);
      const receipt = receipts[0];
      assert.equal(receipt.turnId, turn.turnId);
      assert.equal(receipt.runtimeGeneration, turn.runtimeGeneration);
      assert.equal(receipt.payload.steerId, 'use-b');
      assert.equal(receipt.payload.status, 'folded');
    } finally {
      buffered = 0;
      process.stdout.emit('drain');
      await codexResetRuntimePersistent({ ...data, dispose: true });
      await sending.catch(() => {});
      resetProcessEventQueueForTests();
      writer.close();
      if (original === undefined) delete process.stdout._safeWriteLine;
      else process.stdout._safeWriteLine = original;
    }
  });

test('operation lifecycle events survive backpressure in operationQueued to operationDone order',
  { timeout: 10_000 }, async () => {
    const data = { channelId: 'operation-order-pressure', sessionEpoch: 'epoch-order', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('delta-burst'), message: 'agent-200',
      clientMessageId: 'cm-operation-order', permissionMode: 'default' };
    const events = [];
    const stream = new EventEmitter();
    stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
    let buffered = 65 * 1024 * 1024;
    const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
    const original = process.stdout._safeWriteLine;
    process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
    try {
      const result = await codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
      assert.equal(result.outcome, 'completed');
      assert.ok(getProcessEventQueueStats().durablePending >= 3, 'lifecycle events use durable storage');
      buffered = 0;
      process.stdout.emit('drain');
      await new Promise(resolve => setImmediate(resolve));
      const done = events.find(event => event.kind === 'operationDone'
        && event.channelId === data.channelId);
      assert.ok(done);
      const opId = done.clientOperationId;
      const lifecycle = events.filter(event => event.clientOperationId === opId
        && ['operationQueued', 'turnStarted', 'operationDone'].includes(event.kind));
      assert.deepEqual(lifecycle.map(event => event.kind),
        ['operationQueued', 'turnStarted', 'operationDone']);
      process.stdout.emit('drain');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(events.filter(event => event.kind === 'operationDone'
        && event.clientOperationId === opId).length, 1);
    } finally {
      buffered = 0;
      process.stdout.emit('drain');
      resetProcessEventQueueForTests();
      writer.close();
      if (original === undefined) delete process.stdout._safeWriteLine;
      else process.stdout._safeWriteLine = original;
      await codexResetRuntimePersistent({ ...data, dispose: true });
    }
  });

test('steer receipts from different runtimes remain isolated when the steer id is reused',
  { timeout: 15_000 }, async () => {
    const data = { channelId: 'steer-runtime-isolation', sessionEpoch: 'epoch-1', cwd: testCwd,
      codexCommandPrefix: peerCommandPrefix('steer-turn'), message: 'work', clientMessageId: 'cm-runtime-1' };
    const events = [];
    const stream = new EventEmitter();
    stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
    let buffered = 65 * 1024 * 1024;
    const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
    const original = process.stdout._safeWriteLine;
    process.stdout._safeWriteLine = (obj, options) => writer.writeObject(obj, options);
    const steer = async () => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          const result = await codexSteerPersistent({ ...data, steerId: 'same-steer', message: 'Use B',
            sessionId: PEER_THREAD_ID, threadId: PEER_THREAD_ID, turnId: PEER_TURN_ID });
          if (result.accepted) return result;
        } catch (error) {
          if (error?.code !== 'no_active_turn') throw error;
        }
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('steer was never accepted by an active turn');
    };
    let sending = null;
    try {
      for (const generation of [1, 2]) {
        sending = codexSendPersistent({ ...data, clientMessageId: `cm-runtime-${generation}` },
          { titleDependencies: { enabled: async () => false } });
        const accepted = await steer();
        assert.equal(accepted.accepted, true);
        assert.equal((await sending).outcome, 'completed');
        assert.ok(getProcessEventQueueStats().durablePending >= generation * 4);
        if (generation === 1) {
          await codexResetRuntimePersistent({ ...data, reason: 'runtime-isolation-reset' });
        }
      }
      buffered = 0;
      process.stdout.emit('drain');
      process.stdout.emit('drain');
      await new Promise(resolve => setImmediate(resolve));
      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && events.filter(event => event.kind === 'steerResult').length < 2) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      const receipts = events.filter(event => event.kind === 'steerResult'
        && event.channelId === data.channelId);
      assert.equal(receipts.length, 2);
      assert.deepEqual(receipts.map(event => event.runtimeGeneration).sort(), [1, 2]);
      assert.ok(receipts.every(event => event.payload.steerId === 'same-steer'
        && event.payload.status === 'folded'));
      process.stdout.emit('drain');
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(events.filter(event => event.kind === 'steerResult'
        && event.channelId === data.channelId).length, 2);
    } finally {
      buffered = 0;
      process.stdout.emit('drain');
      await sending?.catch(() => {});
      await codexResetRuntimePersistent({ ...data, dispose: true });
      resetProcessEventQueueForTests();
      writer.close();
      if (original === undefined) delete process.stdout._safeWriteLine;
      else process.stdout._safeWriteLine = original;
    }
  });

test('a plain reset cancels queued history reads while preserving the registered service',
  { timeout: 10_000 }, async t => {
    const data = { channelId: 'history-plain-reset', cwd: testCwd, threadId: 'th-test-root-0001',
      codexCommandPrefix: peerCommandPrefix('early-notification') };
    const ready = Promise.withResolvers();
    const unblock = Promise.withResolvers();
    let started = 0;
    t.mock.method(CodexAppServerService.prototype, 'readOnly', async method => {
      if (method === 'thread/read') {
        if (++started === 4) ready.resolve();
        await unblock.promise;
        return { thread: { id: data.threadId } };
      }
      return { data: [], nextCursor: null };
    });
    const results = Promise.allSettled(Array.from({ length: 5 }, () => codexReadHistoryPagePersistent(data)));
    try {
      await ready.promise;
      assert.equal(started, 4);
      await codexResetRuntimePersistent({ ...data, reason: 'plain-reset' });
      unblock.resolve();
      const settled = await results;
      assert.equal(settled[4].status, 'rejected');
      assert.equal(started, 4);
      assert.equal(getCodexRuntimeSnapshot().sessionCount, 1, 'plain reset keeps the session service');
    } finally {
      unblock.resolve();
      await codexResetRuntimePersistent({ ...data, dispose: true });
    }
  });

test('child environment and privacy scope follow the same frozen or explicit home', async t => {
  const previous = process.env.CODEX_HOME;
  const original = CodexAppServerService.prototype.ensureRuntime;
  let runtime;
  t.mock.method(CodexAppServerService.prototype, 'ensureRuntime', function (...args) {
    runtime = this;
    return original.apply(this, args);
  });
  const base = { ...process.env };
  delete base.CODEX_HOME;
  process.env.CODEX_HOME = join(testCwd, 'transient');
  const data = { channelId: 'home-scope', cwd: testCwd, authMode: 'managed',
    codexCommandPrefix: peerCommandPrefix('early-notification') };
  try {
    setCodexPristineBaseEnv(base);
    await codexPreconnectPersistent(data);
    assert.equal(runtime.client.env.CODEX_HOME, undefined);
    assert.equal(runtime.privacyIndex.scope, 'default');
    const home = join(testCwd, 'frozen');
    setCodexPristineBaseEnv({ ...base, CODEX_HOME: home });
    await codexPreconnectPersistent(data);
    assert.equal(runtime.client.env.CODEX_HOME, home);
    assert.equal(runtime.privacyIndex.scope, home);
    const explicit = join(testCwd, 'explicit');
    await codexPreconnectPersistent({ ...data, codexHome: explicit });
    assert.equal(runtime.client.env.CODEX_HOME, explicit);
    assert.equal(runtime.privacyIndex.scope, explicit);
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    setCodexPristineBaseEnv({ ...process.env, CODEX_HOME: join(testCwd, 'native-home') });
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('validation rejects unavailable metadata without replacing the existing writer', async t => {
  const data = { channelId: 'switch-probe', threadId: 'th-test-root-0001', cwd: testCwd,
    codexCommandPrefix: peerCommandPrefix('early-notification'), model: 'test-model' };
  await codexPreconnectPersistent(data);
  const snapshot = getCodexRuntimeSnapshot().sessions[0];
  const original = CodexAppServerClient.prototype.request;
  let reads = 0;
  t.mock.method(CodexAppServerClient.prototype, 'request', function (method, params, options) {
    if (method === 'thread/read') {
      reads++;
      return Promise.resolve({ thread: { id: params.threadId } });
    }
    return original.call(this, method, params, options);
  });
  assert.deepEqual(await codexValidateSupplierPersistent({ ...data, baseUrl: 'http://127.0.0.1:1/v1' }),
    { supported: false, errorCode: 'CODEX_PROVIDER_CHECK_FAILED' });
  assert.equal(reads, 1);
  assert.equal(getCodexRuntimeSnapshot().sessionCount, 1);
  assert.equal((await codexCompactPersistent(data)).outcome, 'completed');
  assert.equal(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration, snapshot.runtimeGeneration);
});

test('review preserves a child approval during the asynchronous ancestry check', async t => {
  const data = { channelId: 'review-check', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('child-interaction'),
    baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model' };
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const request = CodexAppServerClient.prototype.request;
  t.mock.method(CodexAppServerClient.prototype, 'request', async function (method, params, options) {
    if (method === 'thread/read' && params.threadId === 'th-test-child-0002') {
      entered.resolve();
      await release.promise;
    }
    return request.call(this, method, params, options);
  });
  const parent = codexSendPersistent({ ...data, message: 'start child' },
    { titleDependencies: { enabled: async () => false } });
  const approvals = () => codexEvents().filter(event => event.kind === 'interactionRequested');
  try {
    await entered.promise;
    assert.equal((await parent).outcome, 'completed');
    assert.equal(approvals().length, 0);
    await assert.rejects(codexReviewPersistent(data), { code: 'CODEX_ROUTE_BUSY' });
  } finally {
    release.resolve();
  }
  for (let i = 0; !approvals().length && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(approvals().length, 1);
  const rpcId = approvals()[0].payload.rpcId;
  assert.equal((await codexRespondInteractionPersistent({ ...data, rpcId, result: { decision: 'decline' } })).replied, true);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration, 1);
});

test('review cannot rebuild the runtime while a completed parent still owns a child approval', async () => {
  const data = { channelId: 'review-child', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('child-interaction'),
    baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model' };
  await codexSendPersistent({ ...data, message: 'start child' }, { titleDependencies: { enabled: async () => false } });
  const request = () => codexEvents().find(event => event.kind === 'interactionRequested');
  for (let i = 0; !request() && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 20));
  const rpcId = request().payload.rpcId;
  await assert.rejects(codexReviewPersistent(data), { code: 'CODEX_ROUTE_BUSY' });
  assert.equal((await codexRespondInteractionPersistent({ ...data, rpcId, result: { decision: 'decline' } })).replied, true);
  assert.equal(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration, 1);
});

for (const shutdown of [false, true]) {
  test(`${shutdown ? 'shutdown' : 'dispose'} cancels a queued compact during a route rebuild`, async t => {
    const data = { channelId: 'retire-queue', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('early-notification'),
      threadId: 'th-test-root-0001', model: 'test-model' };
    const preconnect = t.mock.method(CodexAppServerService.prototype, 'preconnect');
    await codexPreconnectPersistent(data);
    const runtime = preconnect.mock.calls[0].this;
    const requests = t.mock.method(CodexAppServerClient.prototype, 'request');
    try {
      const compact = codexCompactPersistent({ ...data, providerRevision: 'second' });
      assert.equal(runtime.state, 'draining');
      assert.equal(runtime.queue.length, 1);
      if (shutdown) await codexShutdownPersistentRuntimes();
      else await codexResetRuntimePersistent({ ...data, dispose: true });
      assert.equal((await compact).outcome, 'cancelled');
      assert.equal(runtime.runtimeGeneration, 1);
      assert.equal(runtime.client, null);
      assert.equal(requests.mock.calls.some(call => call.arguments[0] === 'thread/compact/start'), false);
      assert.equal(getCodexRuntimeSnapshot().sessionCount, 0);
    } finally {
      await runtime.resetRuntime({ reason: 'test-cleanup' });
    }
  });
}

for (const stop of [false, true]) {
  test(`same-route review ${stop ? 'honors Stop' : 'waits for the catalog'} during initialization`, async t => {
    const data = { channelId: 'catalog-review', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('early-notification'),
      threadId: 'th-test-root-0001', baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model' };
    const original = CodexAppServerClient.prototype.request;
    let starts = 0;
    t.mock.method(CodexAppServerClient.prototype, 'request', function (method, params, options) {
      if (method !== 'review/start') return original.call(this, method, params, options);
      starts++;
      const turn = { id: 'review-catalog', status: 'completed' };
      setImmediate(() => this.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn } }));
      return Promise.resolve({ turn });
    });
    const catalog = codexListModelsPersistent(data);
    await assert.rejects(codexReviewPersistent({ ...data, providerRevision: 'different' }), { code: 'CODEX_ROUTE_BUSY' });
    const review = codexReviewPersistent(data);
    if (stop) await codexAbortTurnPersistent(data);
    const [models, outcome] = await Promise.all([catalog, review]);
    assert.equal(models.data[0].model, 'test-model');
    assert.equal(outcome.outcome, stop ? 'cancelled' : 'completed');
    assert.equal(starts, stop ? 0 : 1);
  });
}

test('review follows the same supplier restart when resume finishes ahead of model/list', async t => {
  const data = { channelId: 'review-slow-list', cwd: testCwd, codexCommandPrefix: peerCommandPrefix('early-notification'),
    threadId: 'th-test-root-0001', baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model' };
  const preconnect = t.mock.method(CodexAppServerService.prototype, 'preconnect');
  await codexPreconnectPersistent(data);
  const runtime = preconnect.mock.calls[0].this;
  const original = CodexAppServerClient.prototype.request;
  const release = Promise.withResolvers();
  let starts = 0;
  t.mock.method(CodexAppServerClient.prototype, 'request', async function (method, params, options) {
    if (method === 'model/list') await release.promise;
    if (method !== 'review/start') return original.call(this, method, params, options);
    starts++;
    const turn = { id: 'review-after-switch', status: 'completed' };
    setImmediate(() => this.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn } }));
    return { turn };
  });
  const changed = { ...data, providerRevision: 'next' };
  const catalog = codexListModelsPersistent(changed);
  const review = codexReviewPersistent(changed);
  try {
    assert.equal(runtime.state, 'draining');
    await runtime.runtimeRestart;
    assert.equal(runtime.threadResumes.size, 0);
    assert.equal(starts, 0);
  } finally {
    release.resolve();
  }
  await catalog;
  assert.equal((await review).outcome, 'completed');
  assert.equal(starts, 1);
});

test('rejects a supplier change before overwriting the initializing client', async t => {
  const original = CodexAppServerService.prototype.ensureRuntime;
  let runtime;
  t.mock.method(CodexAppServerService.prototype, 'ensureRuntime', function (...args) {
    runtime = this;
    return original.apply(this, args);
  });
  const data = { channelId: 'startup-route', cwd: testCwd, authMode: 'managed',
    providerRevision: 'first', codexCommandPrefix: peerCommandPrefix('early-notification') };
  const started = codexPreconnectPersistent(data);
  try {
    await assert.rejects(codexSendPersistent({ ...data, providerRevision: 'second', message: 'blocked' }),
      { code: 'CODEX_ROUTE_BUSY' });
    await started;
    assert.equal(runtime.launchOptions.providerRevision, 'first');
    assert.equal(runtime.queue.length, 0);
  } finally {
    await started;
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});

test('a cold native compact uses the resumed model but a new route cannot reuse it', async () => {
  const data = { channelId: 'cold-compact', cwd: testCwd, authMode: 'managed', threadId: 'th-test-root-0001',
    providerRevision: 'original', codexCommandPrefix: peerCommandPrefix('early-notification') };
  try {
    assert.equal((await codexCompactPersistent(data)).outcome, 'completed');
    const changed = { ...data, providerRevision: 'changed' };
    await assert.rejects(codexSendPersistent({ ...changed, message: 'Do not use the old model' }),
      { code: 'CODEX_SEND_MODEL_REQUIRED' });
    assert.equal(getCodexRuntimeSnapshot().sessions[0].state, 'ready', 'unconfirmed send preserves the writer');
    await assert.rejects(codexCompactPersistent(changed), { code: 'CODEX_COMPACT_MODEL_REQUIRED' });
    assert.equal(getCodexRuntimeSnapshot().sessions[0].state, 'ready', 'unconfirmed compact preserves the writer');
    assert.equal((await codexCompactPersistent(data)).outcome, 'completed');
    assert.equal(getCodexRuntimeSnapshot().sessions[0].runtimeGeneration, 1);
    await assert.rejects(codexSendPersistent({ ...changed, message: 'Still missing a model' }),
      { code: 'CODEX_SEND_MODEL_REQUIRED' });
    await assert.rejects(codexCompactPersistent(changed), { code: 'CODEX_COMPACT_MODEL_REQUIRED' });
  } finally {
    await codexResetRuntimePersistent({ ...data, dispose: true });
  }
});


for (const kind of ['operationDone', 'steerResult']) {
  test(`terminal reserve: ${kind} survives a full durable queue without another command`,
    { timeout: 10_000 }, async t => {
      const data = { channelId: 'full-' + kind, sessionEpoch: 'epoch', cwd: testCwd,
        codexCommandPrefix: peerCommandPrefix('steer-turn'), message: 'work', clientMessageId: 'cm-' + kind };
      const original = process.stdout._safeWriteLine;
      const events = [];
      let buffered = 0;
      const stream = new EventEmitter();
      stream.write = (line, encoding, callback) => { events.push(JSON.parse(line)); callback?.(); return true; };
      const writer = new DaemonOutputWriter(stream, { getWritableLength: () => buffered });
      const steer = t.mock.method(CodexAppServerService.prototype, 'steerActiveTurn');
      const started = Promise.withResolvers();
      process.stdout._safeWriteLine = (obj, options) => {
        if (obj.kind === 'turnStarted') started.resolve(obj);
        return writer.writeObject(obj, options);
      };
      const sending = codexSendPersistent(data, { titleDependencies: { enabled: async () => false } });
      try {
        const turn = await started.promise;
        buffered = 65 * 1024 * 1024;
        for (let i = 0; i < 256; i++) {
          assert.equal(deliverProcessEvent({ type: 'daemon', event: 'filler', i }, { durable: true }).accepted, true);
        }
        assert.equal(getProcessEventQueueStats().durablePending, 256);
        const receipt = await codexSteerPersistent({ ...data, steerId: 'keep-b', message: 'Use B',
          sessionId: turn.threadId, threadId: turn.threadId, turnId: turn.turnId });
        assert.equal(receipt.accepted, true);
        assert.equal((await sending).outcome, 'completed');
        buffered = 0;
        process.stdout.emit('drain');
        process.stdout.emit('drain');
        await new Promise(resolve => setImmediate(resolve));
        const delivered = events.filter(e => e.kind === kind && e.channelId === turn.channelId);
        assert.equal(delivered.length, 1);
        assert.equal(delivered[0].clientOperationId, turn.clientOperationId);
        assert.equal(delivered[0].turnId, turn.turnId);
        assert.equal(delivered[0].runtimeGeneration, turn.runtimeGeneration);
        assert.equal(steer.mock.callCount(), 1);
        if (kind === 'steerResult') {
          assert.equal(delivered[0].payload.status, 'folded');
          assert.equal(delivered[0].payload.steerId, 'keep-b');
          assert.ok(events.indexOf(delivered[0]) < events.findIndex(e => e.kind === 'operationDone'));
        }
        assert.equal(getProcessEventQueueStats().pending, 0);
      } finally {
        buffered = 0;
        process.stdout.emit('drain');
        await codexResetRuntimePersistent({ ...data, dispose: true });
        await sending.catch(() => {});
        resetProcessEventQueueForTests();
        writer.close();
        if (original === undefined) delete process.stdout._safeWriteLine;
        else process.stdout._safeWriteLine = original;
      }
    });
}
