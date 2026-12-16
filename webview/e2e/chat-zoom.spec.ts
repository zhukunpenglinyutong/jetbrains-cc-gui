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

test('real wheels stay non-blocking before and after Ctrl zoom, including a lost keyup', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    window.sendToJava = () => {};
  }, APP_VERSION);
  await page.goto('/');
  const messages = page.locator('.messages-container');
  await expect(messages).toBeVisible();
  await page.evaluate(() => window.updateMessages?.(JSON.stringify([
    { type: 'user', id: 'q', content: 'Question' },
    { type: 'assistant', id: 'a', content: 'Long answer. '.repeat(1000) },
  ])));
  const top = () => messages.evaluate(el => el.scrollTop);
  await expect.poll(top).toBeGreaterThan(500);
  await messages.hover();
  const scroll = async () => {
    const before = await top();
    await messages.evaluate(el => {
      el.removeAttribute('data-cancelable');
      el.addEventListener('wheel', e => el.setAttribute('data-cancelable', String(e.cancelable)),
        { once: true, passive: true });
    });
    await page.mouse.wheel(0, -150);
    // Synthetic WheelEvents cannot detect a main-thread blocking listener.
    await expect(messages).toHaveAttribute('data-cancelable', 'false');
    await expect.poll(top).toBeLessThan(before);
  };
  await scroll();
  await page.keyboard.down('Control');
  await page.mouse.wheel(0, -100);
  await expect.poll(() => page.evaluate(() => localStorage.getItem('chatZoom'))).toBe('1.1');
  await page.keyboard.up('Control');
  await scroll();
  await page.evaluate(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true }));
    window.dispatchEvent(new Event('blur'));
  });
  await scroll();
});

test('a Chromium pinch zooms messages and restores the native viewport', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await page.exposeFunction('resetPinch', () => cdp.send('Emulation.setPageScaleFactor', { pageScaleFactor: 1 }));
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    window.sendToJava = message => {
      if (message === 'reset_pinch_zoom:') void (window as Window & { resetPinch(): Promise<void> }).resetPinch();
    };
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.messages-container')).toBeVisible();
  await cdp.send('Input.synthesizePinchGesture', { x: 150, y: 120, scaleFactor: 1.5, gestureSourceType: 'mouse' });
  await expect.poll(() => page.evaluate(() => Number(localStorage.getItem('chatZoom')))).toBeGreaterThan(1);
  await expect.poll(() => page.evaluate(() => window.visualViewport?.scale)).toBe(1);
});
