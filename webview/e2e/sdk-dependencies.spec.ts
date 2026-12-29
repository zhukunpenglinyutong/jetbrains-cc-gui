import { expect, test, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

async function openDependencies(page: Page) {
  await page.addInitScript(version => {
    localStorage.setItem('language', 'zh');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('theme', 'dark');
    window.sendToJava = message => {
      const type = message.split(':')[0];
      if (/^(install|update|uninstall)_dependency$/.test(type)) {
        sessionStorage.setItem('sdkWrite', message);
      }
      if (type === 'get_dependency_status') queueMicrotask(() => {
        const installedVersion = sessionStorage.getItem('sdkInstalled') ?? '0.3.311';
        window.updateDependencyStatus?.(JSON.stringify({
          'claude-sdk': { id: 'claude-sdk', status: 'installed', installedVersion, meetsMinimumVersion: true },
        }));
      });
      if (type === 'get_dependency_versions') queueMicrotask(() => {
        window.dependencyVersionsLoaded?.(JSON.stringify({
          'claude-sdk': {
            sdkId: 'claude-sdk', source: 'remote', latestVersion: '0.3.358',
            versions: ['0.3.358', '0.3.311', '0.3.220'],
          },
        }));
      });
    };
  }, APP_VERSION);
  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display:none!important; }' });
  await page.locator('.header button:has(.codicon-settings-gear)').click();
  await page.locator('[data-settings-tab=dependencies]').click();
  await page.mouse.move(0, 0);
  const panel = page.locator('[data-panel=dependencies]');
  await expect(panel.getByRole('button', { name: '更新到 v0.3.358' })).toBeVisible();
  return panel;
}

const lastWrite = (page: Page) => page.evaluate(() => sessionStorage.getItem('sdkWrite'));

test('compact SDK rows keep versions intact and link directly to the CLI tab', async ({ page }) => {
  const panel = await openDependencies(page);
  for (const width of [270, 320, 368, 460, 900]) {
    await page.setViewportSize({ width, height: 540 });
    // Resizing the viewport fires before React switches the sidebar layout.
    // Wait for that commit so both version labels are measured in the same layout.
    const sidebarLabel = page.locator('[data-settings-tab=dependencies]').getByText('SDK 依赖', { exact: true });
    await expect(sidebarLabel).toBeAttached();
    await expect(sidebarLabel).toBeVisible({ visible: width >= 900 });
    const sdk = panel.getByRole('region', { name: 'Claude Code SDK' });
    const current = await sdk.getByText('v0.3.311').boundingBox();
    const target = await sdk.getByText('v0.3.358').boundingBox();
    expect(current!.height).toBeLessThan(24);
    expect(current!.y).toBe(target!.y);
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width >= 320) {
      const update = await sdk.getByRole('button', { name: '更新到 v0.3.358' }).boundingBox();
      expect(update!.y).toBeLessThan(target!.y);
    }
  }
  await panel.getByRole('button', { name: /Codex CLI/ }).click();
  await expect(page.locator('[aria-controls=panel-cli-tools]')).toHaveAttribute('aria-selected', 'true');
  expect(await lastWrite(page)).toBeNull();
});

test('the version menu selects a rollback without sending it before confirmation', async ({ page }) => {
  const panel = await openDependencies(page);
  await panel.getByRole('button', { name: '目标版本 v0.3.358' }).click();
  const choice = page.getByRole('menuitemradio', { name: 'v0.3.220' });
  await expect(choice).toBeInViewport({ ratio: 1 });
  await choice.click();
  const rollback = panel.getByRole('button', { name: '回退到 v0.3.220' });
  await rollback.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '取消' }).click();
  expect(await lastWrite(page)).toBeNull();
  await rollback.click();
  await dialog.getByRole('button', { name: '回退' }).click();
  expect(await lastWrite(page)).toBe('update_dependency:{"id":"claude-sdk","version":"0.3.220"}');
  await expect(panel.getByRole('button', { name: '更多操作' })).toBeDisabled();
  await page.evaluate(() => window.dependencyInstallProgress?.(JSON.stringify({ sdkId: 'claude-sdk', log: 'Fetching SDK' })));
  await panel.getByRole('button', { name: '安装日志' }).click();
  await expect(panel.getByText('Fetching SDK')).toBeVisible();
});

test('uninstall is a confirmed secondary action and returns to installing the stable version', async ({ page }) => {
  const panel = await openDependencies(page);
  const more = panel.getByRole('button', { name: '更多操作' });
  await expect(panel.getByText('卸载')).toHaveCount(0);
  await more.click();
  await page.getByRole('menuitem', { name: '卸载' }).click();
  expect(await lastWrite(page)).toBeNull();
  await page.getByRole('dialog').getByRole('button', { name: '卸载' }).click();
  expect(await lastWrite(page)).toBe('uninstall_dependency:{"id":"claude-sdk"}');
  await page.evaluate(() => window.dependencyUninstallResult?.(JSON.stringify({ sdkId: 'claude-sdk', success: true })));
  await panel.getByRole('button', { name: '安装 v0.3.358' }).click();
  expect(await lastWrite(page)).toBe('install_dependency:{"id":"claude-sdk","version":"0.3.358"}');
});

test('the update sends the shown version, exposes failures and collapses after success', async ({ page }) => {
  const panel = await openDependencies(page);
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  const update = panel.getByRole('button', { name: '更新到 v0.3.358' });
  await update.click();
  expect(await lastWrite(page)).toBe('update_dependency:{"id":"claude-sdk","version":"0.3.358"}');
  await page.evaluate(() => window.dependencyInstallResult?.(JSON.stringify({
    sdkId: 'claude-sdk', success: false, error: 'ETIMEDOUT',
  })));
  await expect(panel.getByRole('alert')).toBeVisible();
  await panel.getByRole('button', { name: '安装日志' }).click();
  await expect(panel.getByText('ETIMEDOUT')).toBeVisible();
  await panel.getByRole('button', { name: 'SDK 依赖管理' }).click();
  await update.click();
  await page.evaluate(() => {
    sessionStorage.setItem('sdkInstalled', '0.3.358');
    window.dependencyInstallResult?.(JSON.stringify({ sdkId: 'claude-sdk', success: true, installedVersion: '0.3.358' }));
  });
  await expect(panel.getByText('已是最新')).toBeVisible();
  await expect(panel.getByText('v0.3.358')).toHaveCount(1);
  await expect(update).toHaveCount(0);
});

test('a missing Node.js installation links to environment settings', async ({ page }) => {
  const panel = await openDependencies(page);
  await page.evaluate(() => window.nodeEnvironmentStatus?.(JSON.stringify({ available: false })));
  await expect(panel.getByRole('button', { name: '更新到 v0.3.358' })).toBeDisabled();
  await panel.getByRole('button', { name: '去配置' }).click();
  await expect(page.locator('[data-basic-tab=environment]')).toHaveAttribute('aria-pressed', 'true');
  expect(await lastWrite(page)).toBeNull();
});
