import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test('CLI metadata disclosure stays usable when the settings window narrows', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'Runs at explicit viewport widths');
  await page.addInitScript((version) => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    window.sendToJava = (message) => {
      if (message.startsWith('get_cli_status:')) {
        queueMicrotask(() => window.updateCliStatus?.(JSON.stringify({
          gemini: { id: 'gemini', installed: true, version: `1.3.5-preview.20261203+${'build'.repeat(32)}`, path: '/usr/local/bin/agy' },
        })));
      }
    };
  }, APP_VERSION);

  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Provider Management', exact: true }).click();
  await page.getByRole('tab', { name: 'CLI', exact: true }).click();

  const card = page.getByTestId('gemini-idle-reap-card');
  const expand = card.getByRole('button', { name: /^Expand:/ });
  await page.setViewportSize({ width: 720, height: 800 });
  await expect(expand).toBeVisible();
  await page.setViewportSize({ width: 360, height: 800 });
  await expand.focus();
  const panelId = await expand.getAttribute('aria-controls');
  expect(panelId).toBeTruthy();
  const details = card.locator('[id]').filter({ visible: true });
  await expect(details).toHaveCount(0);
  await page.keyboard.press('Enter');
  const collapse = card.getByRole('button', { name: 'Collapse: Stop silent turns automatically', exact: true });
  await expect(collapse).toBeFocused();
  await expect(collapse).toHaveAttribute('aria-expanded', 'true');
  await expect(details).toHaveAttribute('id', panelId!);
  await expect(details).toContainText(/Gemini turn.*no output/i);
  expect(await details.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    await details.evaluate((element) => element.clientWidth),
  );
  await page.keyboard.press('Space');
  await expect(expand).toBeFocused();
  await expect(details).toHaveCount(0);

  // Just above the compact breakpoint, the tool name and a long version
  // badge must still leave enough room to click the path disclosure.
  await page.setViewportSize({ width: 561, height: 800 });
  const expandCliPath = page.getByRole('button', { name: 'Expand: Antigravity CLI', exact: true });
  await expect(expandCliPath).toBeVisible();
  expect(await expandCliPath.evaluate((button) => button.getBoundingClientRect().right)).toBeLessThanOrEqual(
    await expandCliPath.evaluate((button) => button.parentElement!.getBoundingClientRect().right + 1),
  );
  await expandCliPath.click();
  await expect(page.getByText('/usr/local/bin/agy', { exact: true })).toBeVisible();
});
