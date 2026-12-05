import { expect, test, type Locator } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

// A mise/nvm-style path long enough to compete with the name for row width.
const LONG_PATH = '/Users/x/.local/share/mise/installs/node/22.11.0/lib/node_modules/@google/antigravity/bin/agy';

const isTruncated = (locator: Locator) =>
  locator.evaluate((element) => element.scrollWidth > element.clientWidth + 1);

test('CLI rows stay usable when the settings window narrows', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'Runs at explicit viewport widths');
  await page.addInitScript(([version, longPath]) => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    window.sendToJava = (message) => {
      if (message.startsWith('get_cli_status:')) {
        queueMicrotask(() => window.updateCliStatus?.(JSON.stringify({
          gemini: { id: 'gemini', installed: true, version: `1.3.5-preview.20261203+${'build'.repeat(32)}`, path: longPath },
          dsh: { id: 'dsh', installed: true, version: '0.9.4', path: '/usr/local/bin/dsh' },
        })));
      }
      if (message === 'get_dsh_status') {
        // Connected + adopted is the widest host badge.
        queueMicrotask(() => window.updateDshStatus?.(JSON.stringify({
          success: true, installed: true, hostRunning: true, ownership: 'adopted', origin: 'http://127.0.0.1:8787',
        })));
      }
    };
  }, [APP_VERSION, LONG_PATH] as const);

  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Provider Management', exact: true }).click();
  await page.getByRole('tab', { name: 'CLI', exact: true }).click();

  const toggle = page.getByRole('button', { name: /^Antigravity CLI/ });
  const name = toggle.getByText('Antigravity CLI', { exact: true });
  const eye = page.getByRole('button', { name: 'Hide in provider switcher' }).first();
  const hostLabel = page.getByTestId('dsh-host-card').getByText('Local host', { exact: true });
  for (const width of [720, 400, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(toggle).toBeVisible();
    // A very long version and path give way before the name. At 360 the list is
    // only ~215px, narrower than icon + "Antigravity CLI" + chevron + eye.
    if (width >= 400) expect(await isTruncated(name)).toBe(false);
    const rowRight = await toggle.evaluate((button) => button.parentElement!.getBoundingClientRect().right);
    expect(await toggle.evaluate((button) => button.getBoundingClientRect().right)).toBeLessThanOrEqual(rowRight + 1);
    expect(await eye.evaluate((button) => button.getBoundingClientRect().right)).toBeLessThanOrEqual(rowRight + 1);
    // The DSH host actions wrap instead of squeezing the host label.
    await expect(hostLabel).toBeVisible();
    expect(await isTruncated(hostLabel)).toBe(false);
  }

  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const panelId = await toggle.getAttribute('aria-controls');
  expect(panelId).toBeTruthy();
  const details = page.locator(`[id="${panelId}"]`);
  await expect(details).toContainText(LONG_PATH);
  await expect(details.getByTestId('gemini-idle-reap-card')).toBeVisible();
  expect(await details.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(
    await details.evaluate((element) => element.clientWidth),
  );

  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(details).toBeHidden();
});
