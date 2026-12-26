import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test('undated actions clear the bubble without hiding the pending badge', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    window.sendToJava = () => {};
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.messages-container')).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.setProperty('--chat-zoom', '1.7');
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'ABCDEF' },
      { type: 'user', content: 'pending', steerPending: true, timestamp: '' },
    ]));
  });
  const row = page.locator('.message.user').first();
  await row.hover();
  const actions = row.locator('.message-copy-btn-inline');
  await expect(actions).toHaveCount(2);
  await expect(actions.first()).toBeVisible();
  const bubble = await row.locator('.message-content').boundingBox();
  for (const action of await actions.all()) {
    const button = await action.boundingBox();
    expect(button!.y + button!.height).toBeLessThanOrEqual(bubble!.y + 1);
  }
  await expect(page.locator('.message-steer-badge-pending')).toBeVisible();
});

test('restored dates stay consistent across chat, compaction and rewind after a time zone change', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  const zone = (timezoneId: string) => cdp.send('Emulation.setTimezoneOverride', { timezoneId });
  await zone('Asia/Shanghai');
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('language', 'en');
    window.sendToJava = () => {};
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.messages-container')).toBeVisible();
  const original = '2024-02-06T00:01:00.123Z';
  const messages = [
    { type: 'user', timestamp: 1797646861789, content: 'first', raw: { uuid: 'first', timestamp: original } },
    { type: 'assistant', raw: { uuid: 'answer', message: { content: [
      { type: 'tool_use', id: 'tool', name: 'Write', input: { file_path: '/tmp/example.txt', content: 'sample' } },
    ] } } },
    { type: 'system', raw: { uuid: 'boundary', subtype: 'compact_boundary', timestamp: original } },
    { type: 'user', raw: { uuid: 'summary', isCompactSummary: true, message: { content: 'Summary' },
      summarizeMetadata: { messagesSummarized: 17, direction: 'from', userContext: 'Keep API notes' } } },
  ];
  await page.evaluate(rows => {
    window.setSessionId?.('dated-history');
    window.updateMessages?.(JSON.stringify(rows));
  }, messages);
  const label = page.locator('.message.user time').first();
  const card = page.locator('.compact-summary-block');
  const local = (timeZone: string) => new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(original));
  await expect(label).toHaveAttribute('datetime', original);
  await expect(label).toHaveText(local('Asia/Shanghai'));
  await expect(card).toContainText('17');
  await expect(card).toContainText('Keep API notes');
  await expect(card.locator('time')).toHaveText(local('Asia/Shanghai'));
  await card.locator('button').click();

  await zone('America/Los_Angeles');
  await page.evaluate(rows => window.updateMessages?.(JSON.stringify([...rows, {
    type: 'user', content: 'next', timestamp: 1707177660123, raw: { uuid: 'next', timestamp: 9e15 },
  }])), messages);
  const pacific = local('America/Los_Angeles');
  await expect(page.locator('.message.user time')).toHaveText([pacific, pacific]);
  await expect(card.locator('time')).toHaveText(pacific);
  await expect(card.locator('button')).toHaveAttribute('aria-expanded', 'true');
  await page.getByRole('button', { name: 'Rewind', exact: true }).click();
  await expect(page.locator('.rewind-select-item time')).toHaveText(pacific);
  await page.locator('.rewind-select-item').click();
  await expect(page.locator('.rewind-target')).toContainText('first');
  await expect(page.locator('.rewind-target time')).toHaveText(pacific);

  await zone('Asia/Shanghai');
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.rewind-target time')).toHaveText(local('Asia/Shanghai'));
  await expect(label).toHaveText(local('Asia/Shanghai'));
  await expect(label).toHaveAttribute('datetime', original);
});
