import { expect, test, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';
import type { QueuedMessage } from '../src/hooks/useMessageQueue';

test('recovers mixed tasks after closing the page and waits for explicit resume', async ({ context }) => {
  test.setTimeout(90000);
  const snapshots = new Map<string, QueuedMessage[]>();
  const blobs = new Map<string, { id: string; fileName: string; mediaType: string; data: string }>();
  const sent: { text: string; fileTags: { displayPath: string; absolutePath: string }[] | null }[] = [];
  const reference = 'C:/workspace/src/App.tsx#L2-L4';
  const draftReference = 'C:/workspace/other.txt#L1';
  let count = 0;
  await context.exposeBinding('queueTestHost', async ({ page }, raw: string) => {
    const split = raw.indexOf(':');
    const action = raw.slice(0, split);
    if (action === 'load_history_data') {
      await page.evaluate(() => window.setHistoryData?.({ success: true, total: 0, sessions: [{
        sessionId: 'same-history-thread', title: 'Recovered chat', provider: 'claude', messageCount: 0,
        lastTimestamp: new Date().toISOString(),
      }] }));
      return null;
    }
    let payload;
    try { payload = JSON.parse(raw.slice(split + 1) || '{}'); } catch { return null; }
    if (action === 'load_session') {
      await page.evaluate(({ sessionId, transitionToken }: { sessionId: string; transitionToken: string }) => {
        window.sessionTransitionStarted?.(sessionId, 'Recovered chat', transitionToken);
        window.clearMessages?.(undefined, transitionToken);
        window.historyLoadComplete?.(0, transitionToken);
      }, payload);
    }
    if (action === 'queue_recovery') {
      const current = payload.owner ?? `page-${++count}`;
      if (payload.action === 'putAttachment') {
        const key = payload.attachment.data;
        blobs.set(key, payload.attachment);
        return { requestId: payload.requestId, ok: true, blobHash: key };
      }
      const materialize = (items: QueuedMessage[]) => items.map(item => ({ ...item, attachments: item.attachments?.map(attachment => {
        const reference = attachment as typeof attachment & { blobHash?: string };
        return reference.blobHash ? { ...blobs.get(reference.blobHash)! } : attachment;
      }) }));
      if (payload.action === 'write') snapshots.set(current, materialize(payload.items));
      if (payload.action === 'restore') {
        const merged = materialize(payload.items);
        const ids = new Set(merged.map(item => item.id));
        for (const source of payload.sourceOwners) {
          for (const item of snapshots.get(source) ?? []) if (!ids.has(item.id)) { merged.push(item); ids.add(item.id); }
          snapshots.delete(source);
        }
        snapshots.set(current, merged);
      }
      return { requestId: payload.requestId, ok: true, owner: current, revision: 0, items: snapshots.get(current),
        candidates: [...snapshots].filter(([owner, items]) => owner !== current && items.length).map(([owner, items]) => ({ owner, revision: 1, items })) };
    }
    if (action === 'send_message' || action === 'send_message_with_attachments') {
      sent.push({ text: payload.text, fileTags: payload.fileTags });
    }
    if (action === 'get_dependency_status') await page.evaluate(() => window.updateDependencyStatus?.(JSON.stringify({
      'claude-sdk': { status: 'installed', meetsMinimumVersion: true }, 'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
    })));
    return null;
  });
  await context.addInitScript(version => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'claude', claudeModel: 'claude-sonnet-4-6' }));
    window.sendToJava = line => {
      if (line.startsWith('get_session_suppliers:')) {
        const request = JSON.parse(line.slice('get_session_suppliers:'.length));
        window.onSessionSuppliers?.(JSON.stringify({ ...request, bindingToken: 'recovered-chat', modelMappingEnv: {} }));
        return;
      }
      const host = window as typeof window & { queueTestHost: (raw: string) => Promise<unknown> };
      void host.queueTestHost(line).then(reply => {
        if (line.startsWith('queue_recovery:')) window.dispatchEvent(new CustomEvent('queue-recovery-response', { detail: reply }));
      });
    };
  }, APP_VERSION);
  const openHistory = async (page: Page, fromHistory = false) => {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await expect(page.locator('.input-editable')).toBeVisible();
    await page.waitForFunction(() => window.setSessionId && window.showLoading && window.setHistoryData
      && window.insertCodeSnippetAtCursor);
    if (fromHistory) {
      await page.getByRole('button', { name: 'History', exact: true }).click();
      await page.getByText('Recovered chat', { exact: true }).click();
    } else await page.evaluate(() => window.setSessionId?.('same-history-thread'));
    await page.addStyleTag({ content: '#__vconsole { display:none!important; }' });
    await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
  };
  const first = await context.newPage();
  await openHistory(first);
  await first.evaluate(() => window.showLoading?.('true'));
  await expect(first.locator('.stop-button')).toBeVisible();
  const draft = first.locator('.input-editable');
  await draft.fill('first ');
  await draft.press('End');
  await first.evaluate(value => window.insertCodeSnippetAtCursor?.('@' + value), reference);
  await expect(draft.locator('.file-tag')).toHaveAttribute('data-file-path', reference);
  const originalPath = await draft.locator('.file-tag').getAttribute('data-absolute-path');
  expect(originalPath).toBeTruthy();
  await draft.press('Enter');
  await expect(first.locator('.message-queue-item')).toHaveCount(1);
  await first.locator('input[type=file]').first().setInputFiles([
    { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('original file contents') },
    { name: 'screenshot.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jHrsAAAAASUVORK5CYII=', 'base64') },
  ]);
  await draft.fill('second with attachment');
  await draft.press('Enter');
  await expect(first.locator('.message-queue-item')).toHaveCount(2);
  // Wait for the IDE write itself. A normal backup has no visible acknowledgement.
  await expect.poll(() => [...snapshots.values()].flat().map(item => item.content))
    .toEqual([expect.stringContaining('first'), 'second with attachment']);
  await expect(first.locator('.queue-recovery')).toHaveCount(0);
  expect(sent).toEqual([]);
  await first.close();
  const reopened = await context.newPage();
  await openHistory(reopened, true);
  await expect(reopened.locator('.chat-input-box .queue-recovery')).toBeVisible();
  await expect(reopened.getByText('Queue backed up', { exact: true })).toHaveCount(0);
  await reopened.getByRole('button', { name: 'Restore to queue', exact: true }).click();
  await expect(reopened.locator('.message-queue-item')).toHaveCount(2);
  await expect(reopened.locator('.queue-recovery + .message-queue')).toBeVisible();
  await expect(reopened.locator('.queue-recovery')).toContainText('Paused · 2 pending');
  await expect(reopened.locator('.message-queue-send-now')).toHaveCount(0);
  expect(sent).toEqual([]);
  await reopened.locator('.message-queue-item').filter({ hasText: 'second with attachment' }).locator('.message-queue-edit').click();
  await expect(reopened.locator('.queue-recovery')).toContainText('Paused · 1 pending');
  await expect(reopened.locator('.input-editable')).toContainText('second with attachment');
  await expect(reopened.locator('.attachment-tag, .attachment-item').first()).toBeVisible();
  await reopened.evaluate(value => window.insertCodeSnippetAtCursor?.('@' + value), draftReference);
  await expect(reopened.locator('.input-editable .file-tag')).toHaveAttribute('data-file-path', draftReference);
  await reopened.getByRole('button', { name: 'Continue sending', exact: true }).click();
  await expect(reopened.locator('.queue-recovery')).toHaveCount(0);
  await expect.poll(() => sent).toEqual([{
    text: 'first @' + reference,
    fileTags: [{ displayPath: reference, absolutePath: originalPath }],
  }]);
});

test('a long list of uncertain deliveries leaves the composer and controls accessible', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    const pending = Array.from({ length: 2 }, (_, index) => ({
      id: 'pending-' + index, content: 'pending ' + index, queuedAt: index,
    }));
    let restored = false;
    window.sendToJava = line => {
      if (line.startsWith('queue_recovery:')) {
        const { requestId, action } = JSON.parse(line.slice('queue_recovery:'.length));
        if (action === 'restore') restored = true;
        const uncertain = Array.from({ length: 10 }, (_, index) => ({
          id: String(index), content: 'uncertain ' + index, queuedAt: index, dispatching: true,
        }));
        const items = restored ? uncertain : [...pending, ...uncertain];
        const detail = { requestId, ok: true, owner: 'current', items: restored ? pending : [],
          candidates: [{ owner: 'old', revision: 1, items }] };
        queueMicrotask(() => window.dispatchEvent(new CustomEvent('queue-recovery-response', { detail })));
      }
      if (line.startsWith('get_dependency_status:')) setTimeout(() => window.updateDependencyStatus?.(JSON.stringify({
        'claude-sdk': { status: 'installed', meetsMinimumVersion: true },
        'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
      })), 0);
    };
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.queue-recovery-review')).toHaveCount(10);
  await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
  await expect(page.locator('.input-editable')).toBeInViewport();
  await page.locator('.queue-recovery-review').last().scrollIntoViewIfNeeded();
  await expect(page.locator('.queue-recovery-review').last()).toBeInViewport();
  await expect(page.locator('.queue-recovery-toolbar')).toBeInViewport();
  await expect(page.locator('.input-editable')).toBeInViewport();
  await page.locator('.queue-recovery-review').last().getByRole('button', { name: 'Requeue' }).click();
  await expect(page.getByRole('dialog')).toContainText('may already have been executed');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await expect(page.locator('.message-queue-item')).toHaveCount(0);
  await page.getByRole('button', { name: 'Restore to queue' }).click();
  await expect(page.locator('.message-queue-item')).toHaveCount(2);
  await expect(page.locator('.queue-recovery-review')).toHaveCount(10);
  await page.setViewportSize({ width: 320, height: 365 });
  await page.locator('.queue-recovery-review').last().scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: 'Continue sending' })).toBeInViewport();
  await expect(page.locator('.queue-recovery-review').last()).toBeInViewport();
  await expect(page.locator('.message-queue')).toBeInViewport();
  await expect(page.locator('.input-editable')).toBeInViewport();
  await expect(page.locator('.button-area')).toBeInViewport({ ratio: 1 });
});
