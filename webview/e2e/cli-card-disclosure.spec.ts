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
    let hostAttempts = 0;
    window.sendToJava = (message) => {
      if (message.startsWith('get_cli_status:')) {
        queueMicrotask(() => window.updateCliStatus?.(JSON.stringify({
          gemini: { id: 'gemini', installed: true, version: `1.3.5-preview.20261203+${'build'.repeat(32)}`, path: longPath },
          dsh: { id: 'dsh', installed: true, version: '0.3.0-rc.4', path: '/usr/local/bin/dsh' },
        })));
      }
      if (message === 'get_dsh_status') {
        queueMicrotask(() => window.updateDshStatus?.(JSON.stringify({
          success: true, installed: true, hostRunning: false,
        })));
      } else if (message === 'start_dsh_host') {
        // Lifecycle replies omit the CLI installation status.
        const result = ++hostAttempts === 1
          ? { success: false, error: 'dsh HTTP 404: not found' }
          : { success: true, hostRunning: true, ownership: 'adopted', origin: 'http://127.0.0.1:8787' };
        queueMicrotask(() => window.updateDshStatus?.(JSON.stringify(result)));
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
  const host = page.getByTestId('dsh-host-card');
  await host.getByRole('button', { name: 'Start host' }).click();
  await expect(host).toContainText('Connection failed');
  await expect(host).toContainText('dsh HTTP 404');
  await host.getByRole('button', { name: 'Retry' }).click();
  await expect(host).toContainText('Connected · adopted');
  await expect(host).not.toContainText('dsh HTTP 404');

  // Connected + adopted is the widest host badge.
  const hostLabel = host.getByText('Local host', { exact: true });
  for (const width of [720, 400, 360, 320]) {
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

test('CLI settings can retry a manual Codex update with chat reminders off', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('language', 'en');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('cli-update-v1:enabled', 'false');
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'claude' }));
    let attempts = 0;
    window.sendToJava = message => {
      if (message === 'get_cli_status:') {
        queueMicrotask(() => window.updateCliStatus?.(JSON.stringify({
          codex: { id: 'codex', installed: true, version: '0.177.1', path: '/opt/homebrew/bin/codex' },
        })));
      } else if (message.startsWith('check_cli_update:')) {
        const request = JSON.parse(message.slice('check_cli_update:'.length));
        if (request.manual && request.id === 'codex') {
          queueMicrotask(() => window.onCliUpdateCheck?.(JSON.stringify({
            ...request, result: { currentVersion: '0.177.1', latestVersion: '0.177.4', updateAvailable: true, homebrew: true },
          })));
        }
      } else if (message.startsWith('install_cli_update:')) {
        const request = JSON.parse(message.slice('install_cli_update:'.length));
        const result = ++attempts === 1 ? { status: 'failed' } : { status: 'updated', version: '0.177.4' };
        queueMicrotask(() => window.onCliUpdateInstall?.(JSON.stringify({ ...request, ...result })));
      }
    };
  }, APP_VERSION);
  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'Provider Management', exact: true }).click();
  await page.getByRole('tab', { name: 'CLI', exact: true }).click();
  const codex = page.getByRole('button', { name: /^Codex CLI/ });
  await codex.click();
  await page.getByRole('button', { name: 'Check for updates', exact: true }).click();
  await page.getByRole('button', { name: 'Update now', exact: true }).click();
  const card = page.getByRole('complementary', { name: 'CLI update available' });
  await expect(card).toContainText('Codex CLI update failed');
  await card.getByRole('button', { name: 'Retry' }).click();
  await expect(card).toContainText('Codex CLI updated');
  await expect(codex).toContainText('v0.177.4');
  await expect(page.getByRole('checkbox', { name: /Show update reminders/ })).not.toBeChecked();
});
