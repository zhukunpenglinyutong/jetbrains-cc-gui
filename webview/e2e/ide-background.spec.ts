import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test('IDE wallpaper is opt-in and falls back to the saved chat color', async ({ page }) => {
  const wallpaper = 'https://cc-gui-webview.local/background/2233689e-10df-4db7-a648-ceb65f73345d.png';
  await page.route(wallpaper, route => route.fulfill({
    contentType: 'image/png',
    body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mNgAAIAAAUAAen63NgAAAAASUVORK5CYII=', 'base64'),
  }));
  await page.addInitScript(({ version, wallpaper }) => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('language', 'en');
    localStorage.setItem('chatBgColor', '#122334');
    window.sendToJava = message => {
      if (message.startsWith('set_ide_background:')) {
        sessionStorage.setItem('ideBackground', message.slice('set_ide_background:'.length));
      } else if (message !== 'get_ide_background:') {
        return;
      }
      const enabled = sessionStorage.getItem('ideBackground') === 'true';
      window.onIdeBackgroundChanged?.(enabled, enabled ? wallpaper : '');
    };
  }, { version: APP_VERSION, wallpaper });
  await page.goto('/');
  const app = page.locator('#app');
  const messages = page.locator('.messages-container');
  const expectChatColor = async () => {
    await expect(app).toHaveCSS('background-image', 'none');
    await expect(messages).toHaveCSS('background-color', 'rgb(18, 35, 52)');
  };
  const toggleWallpaper = async (enabled: boolean) => {
    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('button', { name: 'Appearance', exact: true }).click();
    const checkbox = page.getByLabel('Use IDEA background image', { exact: true });
    await expect(checkbox).toBeChecked({ checked: !enabled });
    await page.locator('label').filter({ has: checkbox }).click();
    await expect(checkbox).toBeChecked({ checked: enabled });
    await page.locator('button').filter({ has: page.locator('.codicon-arrow-left') }).click();
  };

  await expectChatColor();
  const png = page.waitForResponse(wallpaper);
  await toggleWallpaper(true);
  expect((await png).ok()).toBe(true);
  await expect(app).toHaveCSS('background-image', `url("${wallpaper}")`);
  await expect(messages).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(page.locator('.input-area')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');

  // Clearing the IDE image leaves the opt-in intact, including across a reload.
  await page.evaluate(() => window.onIdeBackgroundChanged?.(true, ''));
  await expectChatColor();
  await page.reload();
  await expect(app).toHaveCSS('background-image', `url("${wallpaper}")`);
  await toggleWallpaper(false);
  await expectChatColor();
});
