/**
 * Browser coverage for the Codex and Pi steer flows in the real webview.
 *
 * These tests drive the shipped webview in Chromium and act on it the way a
 * user does: a Codex turn is running, a message is queued behind it, and the
 * steer action injects that row into the live turn. The backend is stubbed at
 * the bridge boundary the plugin uses, and the stub answers with the same
 * receipt shapes the Java host forwards (`onSteerReceipt`).
 *
 * Covered: a steer the runtime folds, a steer the runtime rejects (the row
 * returns to the queue and can be sent again), a turn that fails or is
 * cancelled (the row becomes undelivered and can be requeued), and several
 * queued messages steered one after another.
 */

import { expect, test as base, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

const test = base.extend<{ provider: 'pi' | 'codex' }>({ provider: ['codex', { option: true }] });

type SteerRequest = { steerId: string; sessionId: string; text: string };
type SteerWindow = Window & typeof globalThis & {
  __steerRequests: SteerRequest[];
  __probe: string;
  __sentMessages: string[];
  __sentSkills?: { name: string; path: string }[];
  sendToJava?: (message: string) => void;
};

/** Text currently held by the contenteditable input. */
function editable(page: Page) {
  return page.locator('.input-editable');
}

/** Submits while the chat is busy so the message lands in the queue. */
async function queueMessage(page: Page, text: string) {
  await editable(page).fill(text);
  await editable(page).press('Enter');
  await expect(page.locator('.message-queue')).toContainText(text);
}

/** Starts a native turn and advertises that it can accept a steer. */
async function startNativeTurn(page: Page, sessionId = 'codex-session') {
  await page.evaluate((id) => {
    window.setSessionId!(id);
    window.updateMessages!(JSON.stringify([{ type: 'user', content: 'Question' }]));
    window.showLoading!('true');
    window.onStreamStart!();
    window.onSteerCapabilities!(JSON.stringify({ sessionId: id, steer: true, requestId: (window as SteerWindow).__probe,
      threadId: id, turnId: 'turn', runtimeSessionEpoch: 'epoch' }));
    window.onContentDelta!('Working');
  }, sessionId);
  await expect(page.locator('.message .message-content')).toHaveText(['Question', 'Working']);
}

/**
 * Steers one queued row and returns the request the webview sent.
 *
 * Every in-flight attempt owns one pending badge, so the badge count grows
 * with each steer instead of staying at one.
 */
async function steerRow(page: Page, text: string): Promise<SteerRequest> {
  const before = await page.locator('.message-steer-badge-pending').count();
  await page.locator('.message-queue-item').filter({ hasText: text })
    .locator('.message-queue-steer').click();
  await expect(page.locator('.message-steer-badge-pending')).toHaveCount(before + 1);
  const requests = await page.evaluate(() => (window as SteerWindow).__steerRequests);
  const request = requests[requests.length - 1];
  expect(request.steerId).toBeTruthy();
  return request;
}

test.beforeEach(async ({ page, provider }) => {
  await page.addInitScript(({ appVersion, provider }) => {
    localStorage.setItem('lastSeenChangelogVersion', appVersion);
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider,
      codexModel: 'gpt-5-codex',
      codexPermissionMode: 'default',
    }));

    const bridge = window as SteerWindow;
    bridge.__steerRequests = [];
    bridge.__sentMessages = [];
    bridge.sendToJava = (message) => {
      if (message.startsWith('steerCapabilitiesRequest:')) bridge.__probe = message.split(':')[1];
      if (message.startsWith('queue_recovery:')) {
        const request = JSON.parse(message.slice('queue_recovery:'.length));
        const detail = { requestId: request.requestId, ok: true, owner: 'codex-test', candidates: [],
          revision: request.revision ?? 0, blobHash: 'test-attachment' };
        queueMicrotask(() => window.dispatchEvent(new CustomEvent('queue-recovery-response', { detail })));
      }
      if (message.startsWith('get_working_directory:')) {
        setTimeout(() => window.updateWorkingDirectory?.(JSON.stringify({ projectPath: '/repo' })), 0);
      }
      if (message.startsWith('refresh_slash_commands:')) setTimeout(() => window.updateSlashCommands?.('[]'), 0);
      if (message.startsWith('codex_native_list_skills:')) {
        const { requestId, cwd = '/repo' } = JSON.parse(message.slice('codex_native_list_skills:'.length));
        const skills = [
          { name: 'review', description: 'Project copy', path: '/repo/review/SKILL.md' },
          { name: 'review', description: 'Personal copy', path: '/user/review/SKILL.md' },
        ];
        setTimeout(() => window.onCodexNativeData?.(JSON.stringify({
          requestType: 'codex_native_list_skills', requestId, cwd, cwdExplicit: false, data: [{ cwd, skills }],
        })), 0);
      }
      if (message.startsWith('steer_message:')) {
        bridge.__steerRequests.push(JSON.parse(message.slice('steer_message:'.length)));
      }
      if (message.startsWith('send_message:')) {
        const sent = JSON.parse(message.slice('send_message:'.length));
        bridge.__sentMessages.push(sent.text);
        bridge.__sentSkills = sent.codexSettings?.skills;
      }
      if (message.startsWith('send_message_with_attachments:')) {
        bridge.__sentMessages.push(JSON.parse(message.slice('send_message_with_attachments:'.length)).text);
      }
      if (message.startsWith('get_dependency_status:')) {
        setTimeout(() => {
          window.updateDependencyStatus?.(JSON.stringify({
            'claude-sdk': { status: 'installed', meetsMinimumVersion: true },
            'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
            'pi': { status: 'installed', meetsMinimumVersion: true },
          }));
        }, 0);
      }
    };
  }, { appVersion: APP_VERSION, provider });

  await page.goto('/');
  await expect(editable(page)).toBeVisible();
  await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
});

test.describe('Pi steer', () => {
  test.use({ provider: 'pi' });

  test('a first stream can steer when Pi persists its session after stream start', async ({ page }) => {
    const [before, after] = await page.evaluate(() => {
      window.showLoading!('true');
      window.onStreamStart!();
      const before = (window as SteerWindow).__probe;
      window.setSessionId!('saved-pi');
      const after = (window as SteerWindow).__probe;
      window.onSteerCapabilities!(JSON.stringify({ provider: 'pi', sessionId: 'saved-pi', steer: true,
        requestId: after, turnId: 'first-turn', runtimeSessionEpoch: 'epoch' }));
      window.onContentDelta!('Working');
      return [before, after];
    });
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
    await queueMessage(page, 'insert after save');
    expect(await steerRow(page, 'insert after save')).toMatchObject({ sessionId: 'saved-pi', turnId: 'first-turn' });
  });

  test('Stop and late rejection keep both attempts out of automatic sends', async ({ page }) => {
    await startNativeTurn(page, 'pi-session');
    await queueMessage(page, 'slow');
    await queueMessage(page, 'B-follow');
    const first = await steerRow(page, 'slow');
    const second = await steerRow(page, 'B-follow');
    expect(second).toMatchObject({ provider: 'pi', turnId: 'turn' });
    await page.evaluate(({ first, second }) => {
      window.onSteerReceipt!(JSON.stringify({ ...first, status: 'undelivered', reason: 'cancelled' }));
      window.onStreamEnd!();
      window.showLoading!('false');
      window.onSteerReceipt!(JSON.stringify({ ...second, status: 'rejected', reason: 'no_active_turn' }));
    }, { first, second });
    await expect(page.locator('.message-queue-item-steered-failed')).toHaveCount(2);
    expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual([]);
  });

  test('a rejected attachment can be edited after the turn ends', async ({ page }) => {
    await startNativeTurn(page, 'pi-session');
    await page.locator('.hidden-file-input').setInputFiles({
      name: 'rules.txt', mimeType: 'text/plain', buffer: Buffer.from('READ_THE_RULES'),
    });
    await expect(page.locator('.attachment-item')).toHaveCount(1);
    await queueMessage(page, 'keep draft');
    const request = await steerRow(page, 'keep draft');
    await page.evaluate(request => {
      window.onSteerReceipt!(JSON.stringify({ ...request, status: 'rejected', reason: 'attachment_failed' }));
      window.onStreamEnd!();
      window.showLoading!('false');
    }, request);
    await page.locator('.message-queue-edit').click();
    await expect(editable(page)).toHaveText('keep draft');
    await expect(page.locator('.attachment-item')).toHaveCount(1);
    expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual([]);
  });
});

for (const edit of [false, true]) {
  test('a queued Codex correction keeps both selected file paths ' + (edit ? 'after editing' : 'on direct insertion'), async ({ page }) => {
    await startNativeTurn(page);
    const input = editable(page);
    const paths = ['/one/code.ts', '/two with spaces/code.ts'];
    await input.press('End');
    await page.evaluate(path => window.insertFileReferencesAtCursor!([path]), paths[0]);
    await expect(input.locator('.file-tag')).toHaveAttribute('data-file-path', paths[0]);
    await input.fill('Check @code.ts ');
    await expect(input.locator('.file-tag').first()).toHaveAttribute('data-absolute-path', paths[0]);
    await input.press('End');
    await input.press('Backspace');
    await page.keyboard.insertText(', then ');
    await page.evaluate(path => window.insertFileReferencesAtCursor!([path]), paths[1]);
    await expect(input.locator('.file-tag')).toHaveCount(2);
    await input.press('Enter');
    if (edit) {
      await page.locator('.message-queue-edit').click();
      await expect(input.locator('.file-tag')).toHaveCount(2);
      await input.press('Enter');
    }
    const request = await steerRow(page, 'Check');
    expect(request).toMatchObject({
      text: expect.stringContaining('Check @code.ts,'),
      fileTags: paths.map(absolutePath => ({ absolutePath })),
    });
  });
}

test('Codex keeps the draft intact when a non-image file is attached', async ({ page }) => {
  await startNativeTurn(page);
  await page.locator('.hidden-file-input').setInputFiles({
    name: 'rules.txt', mimeType: 'text/plain', buffer: Buffer.from('READ_THE_RULES'),
  });
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await editable(page).fill('Use the attached rules');
  await editable(page).press('Enter');
  await expect(page.getByText(/Codex.*rules\.txt/)).toBeVisible();
  await expect(editable(page)).toHaveText('Use the attached rules');
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await expect(page.locator('.message-queue-item')).toHaveCount(0);
});

test('an edited Codex skill waits for a normal turn with the original selection', async ({ page }) => {
  await startNativeTurn(page);
  await page.evaluate(() => window.updateSlashCommands?.('[]'));
  const input = editable(page);
  await input.fill('');
  await input.pressSequentially('$rev');
  await page.getByText('Personal copy', { exact: true }).click();
  await input.press('Enter');
  await expect(page.locator('.message-queue-state')).toHaveText('Skill queued for the next turn');
  await expect(page.locator('.message-queue-steer')).toHaveCount(0);
  await input.fill('');
  await input.pressSequentially('$rev');
  await page.getByText('Project copy', { exact: true }).click();
  await input.fill('');
  await page.locator('.message-queue-edit').click();
  await expect(input).toContainText('$review');
  await input.press('Enter');
  await expect(page.locator('.message-queue-state')).toHaveText('Skill queued for the next turn');
  await page.evaluate(() => {
    window.onStreamEnd!();
    window.showLoading!('false');
  });
  await expect.poll(() => page.evaluate(() => (window as SteerWindow).__sentSkills))
    .toEqual([{ name: 'review', path: '/user/review/SKILL.md' }]);
  expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toHaveLength(1);
  expect(await page.evaluate(() => (window as SteerWindow).__steerRequests)).toHaveLength(0);
});

test('a steer the Codex runtime folds leaves the queue and marks the row as inserted', async ({ page }) => {
  await startNativeTurn(page);
  await queueMessage(page, 'Use B');

  const request = await steerRow(page, 'Use B');
  expect(request.text).toBe('Use B');
  expect(request.sessionId).toBe('codex-session');

  // The queue row is settled by the receipt, and the transcript shows it.
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'folded', atResult: false,
    }));
  }, request.steerId);

  // The confirmed fold retires the queue row: the transcript bubble already
  // carries the inserted badge, so keeping the row only repeats it.
  await expect(page.locator('.message-queue-item')).toHaveCount(0);
  await expect(page.locator('.message-steer-badge-delivered')).toHaveCount(1);
  await expect(page.locator('.message .message-content')).toHaveText(['Question', 'Working', 'Use B']);
  expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual([]);
});

test('a steer the Codex runtime rejects returns the row to the queue so it can be sent again', async ({ page }) => {
  await startNativeTurn(page);
  await queueMessage(page, 'Rejected steer');

  const request = await steerRow(page, 'Rejected steer');
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'rejected', reason: 'no_active_turn',
    }));
  }, request.steerId);

  // The row is back as a normal queued row and never auto-sent. It names
  // the refusal so the reason survives the toast.
  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await expect(page.locator('.message-queue-item')).toContainText('Rejected steer');
  await expect(page.locator('.message-queue-state')).toContainText('Insertion refused');
  await expect(page.locator('.message-steer-badge-pending')).toHaveCount(0);
  expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual([]);

  // The toast explains the refusal.
  await expect(page.locator('.toast-container')).toContainText('running turn');
});

test('a turn that fails leaves the steered row undelivered and requeueable', async ({ page }) => {
  await startNativeTurn(page);
  await queueMessage(page, 'Doomed steer');

  const request = await steerRow(page, 'Doomed steer');
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'undelivered', reason: 'turn_failed',
    }));
  }, request.steerId);

  // The row stays visible as a failed steer and offers the explicit requeue.
  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await expect(page.locator('.message-queue-item-steered-failed')).toHaveCount(1);
  await expect(page.locator('.message-queue-state')).toContainText('Not delivered');
  await expect(page.locator('.message-queue-requeue')).toHaveCount(1);
  await expect(page.locator('.message-steer-badge-pending')).toHaveCount(0);
  expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual([]);

  // Requeue asks for confirmation, then puts the row back into the queue.
  await page.locator('.message-queue-requeue').click();
  await expect(page.locator('.confirm-dialog')).toBeVisible();
  await page.locator('.confirm-dialog button.confirm-button, .confirm-dialog .btn-primary').first().click();
  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await expect(page.locator('.message-queue-item-steered-failed')).toHaveCount(0);
});

test('a cancelled turn leaves the steered row undelivered as well', async ({ page }) => {
  await startNativeTurn(page);
  await queueMessage(page, 'Cancelled steer');

  const request = await steerRow(page, 'Cancelled steer');
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'undelivered', reason: 'cancelled',
    }));
  }, request.steerId);

  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await expect(page.locator('.message-queue-item-steered-failed')).toHaveCount(1);
  await expect(page.locator('.message-queue-requeue')).toHaveCount(1);
});

for (const outcome of [
  { status: 'accepted', deliveryUnconfirmed: true },
  { status: 'undelivered', reason: 'delivery_unknown' },
]) {
  test(`${outcome.status} without proof stays paused through idle and replay until explicit retry`, async ({ page }) => {
    await startNativeTurn(page);
    await queueMessage(page, 'Only once');
    const request = await steerRow(page, 'Only once');
    await page.evaluate(({ request, outcome }) => {
      const lost = JSON.stringify({ ...request, ...outcome });
      window.onSteerReceipt!(lost);
      window.onStreamEnd!();
      window.showLoading!('false');
      window.onSteerReceipt!(lost);
    }, { request, outcome });
    await expect(page.locator('.message-queue-item-steered-unconfirmed')).toHaveCount(1);
    expect(await page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual([]);
    await page.locator('.message-queue-requeue').click();
    await page.locator('.confirm-dialog button.confirm-button, .confirm-dialog .btn-primary').first().click();
    await expect.poll(() => page.evaluate(() => (window as SteerWindow).__sentMessages)).toEqual(['Only once']);
    expect(await page.evaluate(() => (window as SteerWindow).__steerRequests)).toHaveLength(1);
  });
}

test('several queued messages are steered one after another and settle independently', async ({ page }) => {
  await startNativeTurn(page);
  await queueMessage(page, 'First steer');
  await queueMessage(page, 'Second steer');
  await queueMessage(page, 'Third steer');

  await expect(page.locator('.message-queue-item')).toHaveCount(3);

  const first = await steerRow(page, 'First steer');
  const second = await steerRow(page, 'Second steer');
  const third = await steerRow(page, 'Third steer');

  expect(first.steerId).not.toBe(second.steerId);
  expect(second.steerId).not.toBe(third.steerId);
  const requests = await page.evaluate(() => (window as SteerWindow).__steerRequests);
  expect(requests).toHaveLength(3);

  // Each attempt settles on its own receipt.
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'folded', atResult: false,
    }));
  }, first.steerId);
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'rejected', reason: 'no_active_turn',
    }));
  }, second.steerId);
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'undelivered', reason: 'turn_failed',
    }));
  }, third.steerId);

  // Every row settles on its own: the folded row retires (transcript badge),
  // the rejected row is queued again, the failed row stays visible as failed.
  await expect(page.locator('.message-queue-item')).toHaveCount(2);
  await expect(page.locator('.message-queue-item-steered')).toHaveCount(0);
  await expect(page.locator('.message-queue-item-steered-failed')).toHaveCount(1);
  await expect(page.locator('.message-steer-badge-delivered')).toHaveCount(1);
});

test('every steered row shows its own state in the queue', async ({ page }) => {
  // The reported bug: only the first steered row showed "Inserting into this
  // turn…" and the rest showed nothing. Each row must carry its own state.
  await startNativeTurn(page);
  await queueMessage(page, 'Alpha');
  await queueMessage(page, 'Beta');
  await queueMessage(page, 'Gamma');

  const alpha = await steerRow(page, 'Alpha');
  await steerRow(page, 'Beta');
  await steerRow(page, 'Gamma');

  // All three rows are in flight and each one names that state.
  await expect(page.locator('.message-queue-item-steering')).toHaveCount(3);
  await expect(page.locator('.message-queue-state')).toHaveCount(3);
  await expect(page.locator('.message-queue-state')).toHaveText([
    'Inserting into this turn…',
    'Inserting into this turn…',
    'Inserting into this turn…',
  ]);

  // One receipt settles exactly one row; the others keep their own state.
  await page.evaluate((steerId) => {
    window.onSteerReceipt!(JSON.stringify({
      steerId, sessionId: 'codex-session', threadId: 'codex-session', turnId: 'turn', runtimeSessionEpoch: 'epoch', status: 'folded', atResult: false,
    }));
  }, alpha.steerId);

  // The settled row is gone; the two still in flight keep their own markers.
  await expect(page.locator('.message-queue-item')).toHaveCount(2);
  await expect(page.locator('.message-queue-item-steering')).toHaveCount(2);
  await expect(page.locator('.message-queue-state-steering')).toHaveText([
    'Inserting into this turn…',
    'Inserting into this turn…',
  ]);
  await expect(page.locator('.message-steer-badge-delivered')).toHaveCount(1);
});

test('the steer action is hidden when the runtime cannot accept a steer', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId!('codex-no-steer');
    window.showLoading!('true');
    window.onStreamStart!();
    window.onSteerCapabilities!(JSON.stringify({ sessionId: 'codex-no-steer', steer: false }));
  });
  await queueMessage(page, 'Cannot steer');

  await expect(page.locator('.message-queue-item')).toHaveCount(1);
  await expect(page.locator('.message-queue-steer')).toHaveCount(0);
});
