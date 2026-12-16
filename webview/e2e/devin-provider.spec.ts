import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';
import { buildModelCatalog } from '../../ai-bridge/services/devin/models-service.js';
import { buildHistoryMessages, mapSessionInfo } from '../../ai-bridge/services/devin/history-service.js';

// Shapes recorded from `devin acp` (session/new configOptions) and
// `devin models list --format json`, trimmed to three models.
const CONFIG_OPTIONS = [
  { id: 'mode', currentValue: 'accept-edits', options: [{ value: 'accept-edits', name: 'Code' }, { value: 'plan', name: 'Plan' }] },
  {
    id: 'model',
    currentValue: 'claude-opus-5-5-medium',
    options: [
      { value: 'swe-2-1-medium', name: 'SWE-2.1' },
      { value: 'swe-2-high', name: 'SWE-2' },
      { value: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5' },
    ],
  },
];
const FAMILIES = [
  { variants: ['medium', 'low', 'high', 'xhigh', 'max'].map((effort) => ({ model_uid: `swe-2-1-${effort}`, cost_tier: 'Free' })) },
  { variants: ['high', 'medium', 'max'].map((effort) => ({ model_uid: `swe-2-${effort}`, cost_tier: 'Free' })) },
  { variants: ['medium', 'low', 'high', 'xhigh', 'max'].map((effort) => ({ model_uid: `claude-opus-5-5-${effort}` })) },
];

test('Devin CLI: provider, native modes, catalog models and effort reach the send payload', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const catalog = buildModelCatalog(CONFIG_OPTIONS, FAMILIES);
  await page.addInitScript(({ appVersion, catalog }) => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', appVersion);
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'devin', devinModel: 'swe-2-1-medium', devinPermissionMode: 'default', reasoningEffort: 'medium',
    }));
    const bridge = window as unknown as Record<string, any>;
    bridge.__devinEvents = [];
    bridge.__devinSends = [];
    bridge.sendToJava = (message: string) => {
      bridge.__devinEvents.push(message);
      const respond = (callback: string, payload: unknown) => setTimeout(() =>
        bridge[callback]?.(JSON.stringify(payload)), 0);
      if (message.startsWith('get_cli_models:devin')) respond('setCliModels', catalog);
      if (message.startsWith('send_message:')) {
        bridge.__devinSends.push(JSON.parse(message.slice('send_message:'.length)));
        setTimeout(() => bridge.updateLoadingStatus?.(false), 0);
      }
    };
  }, { appVersion: APP_VERSION, catalog });

  await page.goto('/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await expect.poll(() => page.evaluate(() => (window as any).__devinEvents.includes('set_provider:devin'))).toBe(true);

  const trigger = page.getByTestId('model-config-trigger');
  await expect(trigger).toContainText('SWE-2.1');
  await page.screenshot({ path: testInfo.outputPath('devin-chat.png'), animations: 'disabled' });

  await page.getByTitle(/: Devin CLI$/).click();
  await expect(page.getByRole('menuitemradio', { name: /Devin CLI/ })).toHaveAttribute('aria-checked', 'true');
  await page.screenshot({ path: testInfo.outputPath('devin-providers.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');

  // Devin's own postures: Code (default), Plan, Smart, Bypass.
  await page.getByTitle('Devin Code mode').click();
  const modeIds = await page.getByTestId(/^mode-option-/).evaluateAll((nodes) =>
    nodes.map((node) => node.getAttribute('data-testid')));
  expect(modeIds).toEqual(['mode-option-default', 'mode-option-plan', 'mode-option-auto', 'mode-option-bypassPermissions']);
  await page.screenshot({ path: testInfo.outputPath('devin-modes.png'), animations: 'disabled' });
  await page.getByTestId('mode-option-auto').click();

  await trigger.click();
  await expect(page.getByTestId('model-option-claude-opus-5-5-medium')).toContainText('Claude Opus 5.5');
  await page.screenshot({ path: testInfo.outputPath('devin-models.png'), animations: 'disabled' });
  await page.getByTestId('model-config-option-effort').click();
  const dropdown = page.getByTestId('reasoning-selector-dropdown');
  await expect(dropdown.locator('.selector-option')).toHaveCount(5);
  await dropdown.getByText('XHigh', { exact: true }).click();
  await expect(trigger).toContainText('XHigh');

  await page.locator('.input-editable').fill('Hello Devin');
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).__devinSends.length)).toBe(1);
  const sent = await page.evaluate(() => (window as any).__devinSends[0]);
  expect(sent.text).toBe('Hello Devin');
  expect(sent.permissionMode).toBe('auto');
  expect(sent.reasoningEffort).toBe('xhigh');
  const events: string[] = await page.evaluate(() => (window as any).__devinEvents);
  expect(events).toContain('set_mode:auto');
  expect(events.filter((event) => event.startsWith('set_model:')).at(-1)).toBe('set_model:swe-2-1-medium');
  expect(errors).toEqual([]);
});

test('restored Devin Smart and XHigh survive a delayed catalog and a /context send', async ({ page }) => {
  await page.addInitScript(({ version, catalog }) => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'devin', devinModel: 'swe-2-1-medium', devinPermissionMode: 'auto', reasoningEffort: 'xhigh',
    }));
    const sends: unknown[] = [];
    (window as any).sends = sends;
    window.sendToJava = message => {
      if (message.startsWith('get_cli_models:devin')) {
        setTimeout(() => window.setCliModels?.(JSON.stringify(catalog)), 400);
      }
      if (message.startsWith('send_message:')) sends.push(JSON.parse(message.slice('send_message:'.length)));
    };
  }, { version: APP_VERSION, catalog: buildModelCatalog(CONFIG_OPTIONS, FAMILIES) });
  await page.goto('/');
  const trigger = page.getByTestId('model-config-trigger');
  await expect(trigger).toContainText('SWE-2.1');
  await expect(trigger).toContainText('XHigh');
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('model-selection-state')!).reasoningEffort)).toBe('xhigh');
  const input = page.locator('.input-editable');
  await input.fill('/context');
  await input.press('Escape');
  await input.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as any).sends)).toEqual([
    expect.objectContaining({ permissionMode: 'auto', reasoningEffort: 'xhigh', text: '/context' }),
  ]);
});

test('Devin plan approval explains workspace edits and sends only offered modes', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'devin', devinPermissionMode: 'plan' }));
    (window as any).answers = [];
    window.sendToJava = message => {
      if (message.startsWith('plan_approval_response:')) {
        (window as any).answers.push(JSON.parse(message.slice('plan_approval_response:'.length)));
      }
    };
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.evaluate(() => window.showPlanApprovalDialog?.(JSON.stringify({
    requestId: 'plan-1', toolName: 'ExitPlanMode', plan: 'Add tests', devinModes: ['default', 'auto'],
  })));
  const dialog = page.locator('.plan-approval-dialog');
  await expect(dialog.locator('.mode-option')).toHaveCount(2);
  await expect(dialog.locator('.mode-option.selected')).toContainText('Workspace edits run automatically');
  await expect(dialog).not.toContainText(/Claude|manual confirmation|Bypass|Request changes/);
  await dialog.getByRole('button', { name: /Smart/ }).click();
  await dialog.getByRole('button', { name: 'Approve & Execute' }).click();
  await expect.poll(() => page.evaluate(() => (window as any).answers)).toEqual([
    expect.objectContaining({ requestId: 'plan-1', approved: true, targetMode: 'auto' }),
  ]);
});

test('Devin quota shares the weekly reading, supports refresh and never sends a chat prompt', async ({ page }, testInfo) => {
  await page.addInitScript(version => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'devin', devinModel: 'auto' }));
    const events: string[] = [];
    (window as any).__devinEvents = events;
    let query = 0;
    window.sendToJava = message => {
      events.push(message);
      if (!message.startsWith('get_devin_plan_usage:')) return;
      const id = message.split(':')[1];
      const daily = { id: '1d', usedPct: 98, resetsAt: Date.now() + 3600_000 };
      const weekly = { id: '7d', usedPct: 6, resetsAt: Date.now() + 432_000_000 };
      query++;
      const reading = query === 3 ? { status: 'unavailable' } : {
        status: 'ok', fetchedAt: Date.now(), stale: query === 4,
        windows: query === 4 ? [{ id: 'account', usedPct: 18 }] : query === 2 ? [daily, weekly] : [weekly],
      };
      setTimeout(() => window.updateDevinPlanUsage?.(id, JSON.stringify(reading)), 10);
    };
  }, APP_VERSION);
  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  const percentage = page.locator('.plan-usage-pct');
  await expect(percentage).toHaveText('94%');
  await page.locator('.plan-usage-toggle').click();
  const details = page.locator('.quota-details');
  await expect(details).toContainText('Devin plan usage');
  await expect(details).toContainText('6% used');
  await expect(details).toContainText('Estimated reset');
  await page.screenshot({ path: testInfo.outputPath('devin-quota.png'), animations: 'disabled' });
  await page.keyboard.press('Escape');
  await page.getByTitle(/: Devin CLI$/).click();
  await page.getByRole('menuitemradio', { name: 'Devin CLI' }).hover();
  const panel = page.getByRole('region', { name: 'Devin plan usage' });
  await expect(panel).toContainText('Weekly quota');
  await expect(panel).toContainText('94% remaining');
  await page.keyboard.press('Escape');
  const refresh = page.getByRole('button', { name: 'Refresh Devin quota' });
  await refresh.click();
  await expect(percentage).toHaveText('2%');
  await page.locator('.plan-usage-window.switchable').click();
  await expect(percentage).toHaveText('94%');
  await refresh.click();
  await expect(page.locator('.plan-usage.unavailable')).toBeVisible();
  await refresh.click();
  await expect(percentage).toHaveText('82%');
  await expect(page.locator('.quota-summary')).toHaveAttribute('data-status', 'stale');
  await expect(page.locator('.plan-usage')).toHaveAttribute('data-tooltip', /CLI startup reading/);
  await expect(page.locator('.plan-usage-window')).not.toHaveText('7d');
  await refresh.click();
  await expect(percentage).toHaveText('94%');
  const events: string[] = await page.evaluate(() => (window as any).__devinEvents);
  expect(events.filter(event => event.startsWith('get_devin_plan_usage:'))).toHaveLength(5);
  expect(events.some(event => event.startsWith('send_message:'))).toBe(false);
});

test('Devin edits show inline and in the file list with the correct diff after replay', async ({ page }) => {
  const updates = [
    { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'Update the sample' } },
    { sessionUpdate: 'tool_call', toolCallId: 'patch', kind: 'edit', title: 'Edit files',
      _meta: { 'cognition.ai/inferenceToolName': 'apply_patch' },
      rawInput: '*** Begin Patch\n*** Update File: /p/main.ts\n@@\n-before\n+after\n*** Add File: /p/new.ts\n+created\n*** End Patch' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'patch', status: 'completed',
      content: [{ type: 'diff', path: '/p/main.ts', oldText: 'before', newText: 'after' }] },
    { sessionUpdate: 'tool_call', toolCallId: 'format', kind: 'execute', rawInput: { command: 'format' },
      _meta: { 'cognition.ai/inferenceToolName': 'exec' } },
    { sessionUpdate: 'tool_call_update', toolCallId: 'format', status: 'completed', content: [
      { type: 'diff', path: '/p/style.css', oldText: 'a{}', newText: 'a {}' },
      { type: 'diff', path: '/p/empty.ts', oldText: '', newText: 'text' },
      { type: 'diff', path: '/p/old.ts', oldText: 'gone\n', newText: '', _meta: { 'cognition.ai/fileDeleted': true } },
    ] },
    { sessionUpdate: 'tool_call', toolCallId: 'failed', kind: 'edit', status: 'failed',
      _meta: { 'cognition.ai/inferenceToolName': 'apply_patch' },
      rawInput: '*** Begin Patch\n*** Add File: /p/rejected.ts\n+failed\n*** End Patch' },
  ];
  const transcript = buildHistoryMessages(updates, 'devin-edits')
    .map(raw => ({ type: raw.type, content: raw.message.content[0].text ?? '', raw }));
  await page.addInitScript(version => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'devin' }));
    window.sendToJava = message => {
      if (message.startsWith('show_editable_diff:')) {
        (window as any).__devinDiff = JSON.parse(message.slice('show_editable_diff:'.length));
      }
    };
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.evaluate(messages => {
    window.setSessionId?.('devin-edits');
    window.updateMessages?.(JSON.stringify(messages.slice(0, 2)), 1);
  }, transcript);
  await expect(page.locator('.edit-group-header')).toBeVisible();
  await expect(page.locator('.status-panel-tab .tab-stats')).toHaveCount(0);
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages), 2), transcript);
  await expect(page.locator('.status-panel-tab .stat-additions')).toHaveText('+4');
  await expect(page.locator('.status-panel-tab .stat-deletions')).toHaveText('-3');
  const group = page.locator('.edit-group-header').first();
  if (await group.getAttribute('aria-expanded') === 'false') await group.click();
  const main = page.locator('[data-tool-id="patch"]').filter({ hasText: 'main.ts' });
  await expect(main).toBeVisible();
  await main.locator('.edit-line-toggle').click();
  await expect(main.locator('.edit-preview')).toContainText('after');
  await page.locator('.status-panel-tab').last().click();
  const files = page.locator('.file-change-item');
  await expect(files).toHaveCount(5);
  await expect(files.filter({ hasText: 'new.ts' }).locator('.file-change-status')).toHaveText('A');
  await expect(files.filter({ hasText: 'style.css' }).locator('.file-change-status')).toHaveText('M');
  await expect(files.filter({ hasText: 'empty.ts' }).locator('.file-change-status')).toHaveText('M');
  await expect(files.filter({ hasText: 'old.ts' }).locator('.file-change-status')).toHaveText('D');
  await expect(files.filter({ hasText: 'rejected.ts' })).toHaveCount(0);
  await files.filter({ hasText: 'main.ts' }).locator('.diff-btn').click();
  await expect.poll(() => page.evaluate(() => (window as any).__devinDiff)).toMatchObject({
    filePath: '/p/main.ts', operations: [{ oldString: 'before', newString: 'after' }],
  });
});

test('Devin history: group, search by ID and open a transcript without sending a prompt', async ({ page }) => {
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
  const sessions = [
    mapSessionInfo({ sessionId: 'quiet-fox', title: 'Earlier task', updatedAt: yesterday.toISOString() }, '/project'),
    mapSessionInfo({ sessionId: 'new-task', title: 'Recent task', updatedAt: now.toISOString() }, '/project'),
    { sessionId: 'quiet-fox', provider: 'claude', title: 'Wrong CLI' },
  ];
  await page.addInitScript(({ appVersion, sessions }) => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', appVersion);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'devin', devinModel: 'swe-2-1-medium' }));
    const events: string[] = [];
    (window as any).__devinEvents = events;
    window.sendToJava = (message: string) => {
      events.push(message);
      if (message === 'load_history_data:devin') {
        setTimeout(() => window.setHistoryData?.({ success: true, provider: 'devin', sessions }), 0);
      } else if (message.startsWith('load_session:')) {
        const { sessionId, transitionToken } = JSON.parse(message.slice('load_session:'.length));
        setTimeout(() => {
          window.sessionTransitionStarted?.(sessionId, '', transitionToken);
          window.clearMessages?.(10, transitionToken);
          window.setSessionId?.(sessionId, transitionToken);
          window.updateMessages?.(JSON.stringify([
            { type: 'user', content: 'Earlier question' },
            { type: 'assistant', content: 'Previous answer' },
          ]), 11);
          window.historyLoadComplete?.(2, transitionToken);
        }, 0);
      }
    };
  }, { appVersion: APP_VERSION, sessions });
  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.locator('.history-group')).toHaveCount(2);
  await expect(page.locator('.history-item')).toHaveCount(2);
  await page.getByRole('searchbox').fill('quiet-fox');
  await expect(page.locator('.history-item')).toHaveCount(1);
  await page.getByText('Earlier task').click();
  await expect(page.locator('.message.user .message-content')).toHaveText('Earlier question');
  await expect(page.getByText('Previous answer')).toBeVisible();
  const events: string[] = await page.evaluate(() => (window as any).__devinEvents);
  const loads = events.filter(event => event.startsWith('load_session:'));
  expect(loads).toHaveLength(1);
  expect(JSON.parse(loads[0].slice('load_session:'.length))).toMatchObject({ sessionId: 'quiet-fox', provider: 'devin' });
  expect(events.some(event => event.startsWith('send_message:'))).toBe(false);
});
