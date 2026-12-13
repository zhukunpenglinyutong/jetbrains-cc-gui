import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test.beforeEach(async ({ page }) => {
  await page.addInitScript((version) => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    window.sendToJava = () => {};
  }, APP_VERSION);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  await expect(page.locator('.messages-container')).toBeVisible();
});

function conversation(count: number) {
  return Array.from({ length: count }, (_, i) => [
    { type: 'user', id: 'q' + i, content: 'Question ' + (i + 1) },
    { type: 'assistant', id: 'a' + i, content: 'Response ' + (i + 1) + '\n\n' + 'Long answer. '.repeat(70) },
  ]).flat();
}

test('hover opens the directory without stealing focus and supports moving into the list', async ({ page }) => {
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), conversation(5));
  const trigger = page.locator('.turn-directory-trigger');
  const panel = page.locator('.turn-directory-panel');
  const composer = page.locator('.input-editable').first();
  await composer.focus();
  await trigger.hover();
  await expect(panel).toBeVisible();
  await expect(composer).toBeFocused();
  const button = (await trigger.boundingBox())!;
  await page.mouse.move(button.x + 5, button.y + button.height + 1);
  await page.locator('.turn-directory-item').last().hover();
  // Stay in the list past the grace period for crossing the gap below the trigger.
  await page.waitForTimeout(250);
  await expect(panel).toBeVisible();
  await page.mouse.move(1, 1);
  await expect(panel).toHaveCount(0);
  await expect(composer).toBeFocused();
  await trigger.hover();
  await expect(panel).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(composer).toBeFocused();
});

test('a hover preview supports jumping and clicking through to search', async ({ page }) => {
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), conversation(5));
  const trigger = page.locator('.turn-directory-trigger');
  await trigger.hover();
  await page.locator('.turn-directory-item').first().click();
  await expect(trigger).toHaveText(/1\s*\/\s*5/);
  await trigger.hover();
  await trigger.click();
  const search = page.locator('.turn-directory input');
  await expect(search).toBeFocused();
  await search.fill('Question 4');
  await page.mouse.move(1, 1);
  await page.waitForTimeout(250);
  await search.press('Enter');
  await expect(trigger).toHaveText(/4\s*\/\s*5/);
  await expect(trigger).toBeFocused();
});

test('left directory searches all loaded turns without mounting hidden history until navigation', async ({ page }) => {
  const feed = page.locator('.messages-container');
  const trigger = page.locator('.turn-directory-trigger');
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), conversation(1));
  await expect(feed.locator('.message.user')).toHaveCount(1);
  await expect(trigger).toHaveCount(0);
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), conversation(35));
  await expect(trigger).toBeVisible();
  await expect(feed).toHaveCSS('padding-left', '0px');
  await expect(feed.locator('.message.user')).toHaveCount(5);
  await trigger.click();
  const results = page.locator('.turn-directory-item');
  await expect(results).toHaveCount(35);
  await expect(feed.locator('.message.user')).toHaveCount(5);
  const input = page.locator('.turn-directory input');
  await expect(input).toBeFocused();
  await input.fill('absent');
  await expect(results).toHaveCount(0);
  await input.fill('QUESTION 19');
  await expect(results).toHaveCount(1);
  await input.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(input).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveText(/19\s*\/\s*35/);
  await expect(feed.locator('.message.user').filter({ hasText: 'Question 19' })).toBeInViewport();
  await trigger.click();
  await expect(page.locator('.turn-directory-item[aria-current]')).toContainText('Question 19');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await feed.evaluate(el => { el.scrollTop = el.scrollHeight });
  await expect(trigger).toHaveText(/35\s*\/\s*35/);
});

test('a narrow zoomed panel keeps the first bubble clear of the directory', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 740 });
  await page.evaluate(messages => {
    document.documentElement.style.setProperty('--font-scale', '1.15');
    document.documentElement.style.setProperty('--chat-zoom', '1.2');
    window.updateMessages?.(JSON.stringify(messages));
  }, conversation(4).map(m => m.type === 'user' ? { ...m, content: m.content + ' with a longer prompt that wraps across several lines.' } : m));
  const trigger = page.locator('.turn-directory-trigger');
  await trigger.click();
  await page.locator('.turn-directory-item').first().click();
  await expect(trigger).toHaveText(/1\s*\/\s*4/);
  const button = await trigger.boundingBox();
  const bubble = await page.locator('.message.user .message-content').first().boundingBox();
  expect(button!.x).toBeLessThan(25);
  expect(bubble!.y).toBeGreaterThanOrEqual(button!.y + button!.height);
  await trigger.click();
  await page.locator('.turn-directory-item').nth(2).click();
  await expect(trigger).toHaveText(/3\s*\/\s*4/);
  await expect(page.locator('.message.user').nth(2)).toBeInViewport();
});

test('jumping to the first hidden question keeps it visible through later replies', async ({ page }) => {
  const messages = conversation(8);
  await page.evaluate(value => window.updateMessages?.(JSON.stringify(value)), messages);
  const trigger = page.locator('.turn-directory-trigger');
  const feed = page.locator('.messages-container');
  const first = feed.locator('.message.user .message-content').first();
  await trigger.click();
  await expect(page.locator('.turn-directory-item[aria-current]')).toBeInViewport();
  const item = page.locator('.turn-directory-item').first();
  await item.scrollIntoViewIfNeeded();
  await expect(item).toBeInViewport();
  await item.click();
  await expect(trigger).toHaveText(/1\s*\/\s*8/);
  await expect(first).toHaveText('Question 1');
  await expect.poll(() => feed.evaluate(el => el.scrollTop)).toBe(0);
  await expect(page.locator('.turn-directory')).toHaveClass(/is-clear/);
  const button = await trigger.boundingBox();
  const bubble = await first.boundingBox();
  expect(bubble!.x).toBeGreaterThan(button!.x + button!.width);
  expect(bubble!.y).toBeLessThan(button!.y + button!.height);

  await page.evaluate(() => {
    window.onStreamStart?.('directory-stream', '9');
    window.onContentDelta?.('Additional streamed text.');
  });
  await expect(feed).toContainText('Additional streamed text.');
  await expect(trigger).toHaveText(/1\s*\/\s*8/);
  await expect(first).toBeInViewport();
  await page.evaluate(() => window.onStreamEnd?.());
});

test('when all turns fit, the last turn count does not obscure the first question', async ({ page }) => {
  await page.setViewportSize({ width: 486, height: 980 });
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), conversation(2)
    .map(m => m.type === 'assistant' ? { ...m, content: 'Done' } : m));
  await expect(page.locator('.turn-directory-trigger')).toHaveText(/2\s*\/\s*2/);
  await expect(page.locator('.turn-directory')).toHaveClass(/is-clear/);
  await page.locator('.turn-directory-trigger').click();
  await page.locator('.turn-directory-item').first().click();
  await expect(page.locator('.turn-directory-trigger')).toHaveText(/1\s*\/\s*2/);
});
