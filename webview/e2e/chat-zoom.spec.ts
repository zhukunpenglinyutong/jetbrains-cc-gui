import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test('chat zoom follows the active view across settings navigation', async ({ page }) => {
  await page.addInitScript((version) => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('language', 'en');
    window.sendToJava = (message) => {
      if (message.startsWith('set_chat_zoom:')) {
        const count = Number(sessionStorage.getItem('zoomSaveCount') ?? 0);
        sessionStorage.setItem('zoomSaveCount', String(count + 1));
      }
    };
  }, APP_VERSION);
  await page.goto('/');
  const messages = page.locator('.messages-container');
  const zoomIn = { ctrlKey: true, deltaY: -100, bubbles: true, cancelable: true };
  await messages.dispatchEvent('wheel', zoomIn);
  const zoom = () => page.evaluate(() => document.documentElement.style.getPropertyValue('--chat-zoom'));
  await expect.poll(zoom).toBe('1.1');

  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  const header = page.getByRole('heading', { name: 'Settings', exact: true });
  await header.dispatchEvent('wheel', zoomIn);
  await page.keyboard.press('Control+0');
  await expect.poll(zoom).toBe('1.1');
  await expect.poll(() => page.evaluate(() => sessionStorage.getItem('zoomSaveCount'))).toBe('1');

  await page.locator('button').filter({ has: page.locator('.codicon-arrow-left') }).click();
  await expect(messages).toBeVisible();
  await page.keyboard.press('Control+0');
  await expect.poll(zoom).toBe('1');
});
