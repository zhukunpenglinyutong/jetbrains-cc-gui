import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test('MCP save keeps the original profile and a delayed success preserves newer text', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('language', 'en');
    window.sendToJava = message => {
      if (message.startsWith('get_mcp_servers:')) {
        queueMicrotask(() => window.updateMcpServers?.(JSON.stringify([{
          id: 'a', name: 'Pretty', enabled: true, sourceScope: 'global', sourceToken: 'profile-a',
          server: { command: 'one', name: 'Pretty' },
        }]), 'profile-a'));
      } else if (message.startsWith('update_mcp_server:')) {
        sessionStorage.setItem('test-mcp-save', message.slice(message.indexOf(':') + 1));
      }
    };
  }, APP_VERSION);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  const server = page.locator('.server-card').getByTitle('Pretty', { exact: true });
  await server.click();
  await page.locator('[data-preview=mcp]').first().click();
  await expect(page.locator('dialog[data-sample=mcp]')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(server).toHaveAttribute('aria-expanded', 'true');
  await server.click();
  await page.locator('.server-card [aria-haspopup=menu]').click();
  await page.getByRole('menuitem', { name: /Edit/ }).click();
  await expect(server).toHaveAttribute('aria-expanded', 'false');
  const editor = page.locator('.mcp-server-dialog textarea');
  await expect(editor).toHaveValue(/Pretty/);
  const initial = await editor.inputValue();
  await editor.fill(initial.replace('one', 'two'));
  await page.evaluate(() => window.updateMcpServers?.(JSON.stringify([{
    id: 'a', sourceScope: 'global', sourceToken: 'profile-b', server: { command: 'one' },
  }]), 'profile-b'));
  const save = page.locator('.mcp-server-dialog .btn-primary');
  await save.click();
  const request = await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-mcp-save') ?? 'null'));
  expect(request).toMatchObject({
    sourceToken: 'profile-a', originalSpec: { command: 'one', name: 'Pretty' },
    server: { command: 'two', name: 'Pretty' },
  });
  await editor.fill(initial);
  await page.evaluate(requestId => window.onMcpMutationResult?.(JSON.stringify({ requestId, ok: true })), request.requestId);
  await expect(save).toBeEnabled();
  await expect(editor).toHaveValue(initial);
  await save.click();
  const revert = await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-mcp-save') ?? 'null'));
  expect(revert).toMatchObject({
    sourceToken: 'profile-a', originalSpec: { command: 'two', name: 'Pretty' },
    server: { command: 'one', name: 'Pretty' },
  });
});

test('MCP creation waits for the configuration source even for an empty list', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('language', 'en');
    window.sendToJava = () => {};
  }, APP_VERSION);
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await page.getByRole('button', { name: 'MCP Servers', exact: true }).click();
  const add = page.locator('.mcp-header .add-btn');
  await expect(add).toBeDisabled();
  await page.evaluate(() => window.updateMcpServers?.('[]'));
  await expect(add).toBeDisabled();
  await page.evaluate(() => window.updateMcpServers?.('[]', 'profile-a'));
  await expect(add).toBeEnabled();
});

test('MCP folds by effective status and searches loaded tools without fetching every server', async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('language', 'en');
    window.sendToJava = message => {
      if (message.startsWith('get_mcp_servers:')) {
        const servers = ['alpha', 'beta', 'gamma', 'delta'].map(id => ({
          id, enabled: id !== 'beta', server: { command: id }, sourceToken: 'profile-a',
        }));
        queueMicrotask(() => {
          window.updateMcpServers?.(JSON.stringify(servers), 'profile-a');
          window.updateMcpServerStatus?.(JSON.stringify([
            { name: 'alpha', status: 'pending' }, { name: 'beta', status: 'connected' },
            { name: 'delta', status: 'unrecognized' },
          ]));
          window.updateMcpServerTools?.(JSON.stringify({ serverId: 'alpha', tools: [{ name: 'read_files' }] }));
        });
      } else if (message.startsWith('get_mcp_server_tools:')) {
        sessionStorage.setItem('toolRequest', message);
      }
    };
  }, APP_VERSION);
  await page.goto('/');
  await page.locator('.header button:has(.codicon-settings-gear)').click();
  await page.locator('[data-settings-tab=mcp]').click();
  const panel = page.locator('[data-panel=mcp]');
  const headings = panel.locator('h4');
  await expect(headings).toHaveCount(3);
  await expect(headings.first()).toContainText('Connected');
  await expect(headings.nth(1)).toContainText('Unknown');
  await expect(panel.getByText('delta', { exact: true })).toBeVisible();
  await expect(headings.last()).toContainText('Disabled');
  await headings.first().getByRole('button').press('Enter');
  await expect(panel.getByText('alpha', { exact: true })).toHaveCount(0);
  await expect(panel.getByText('beta', { exact: true })).toBeVisible();
  await panel.getByRole('searchbox').fill('read_files');
  await expect(panel.locator('article')).toHaveCount(1);
  await expect(panel.getByText('alpha', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem('toolRequest'))).toBeNull();
  await panel.getByText('alpha', { exact: true }).click();
  await expect(panel.getByText(/^Tools\b/)).toHaveCount(1);
  await expect(panel.getByText('Tools (1)')).toBeVisible();
  await panel.getByRole('searchbox').fill('');
  await panel.getByRole('combobox').click();
  await panel.getByRole('option', { name: /Disabled/ }).click();
  await expect(panel.locator('article')).toHaveCount(1);
  await expect(panel.getByRole('switch')).not.toBeChecked();
});

test('MCP filter stays inside a short settings panel at large font sizes', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 365 });
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('fontSizeLevel', '6');
    window.sendToJava = () => {};
  }, APP_VERSION);
  await page.goto('/');
  await page.locator('.header button:has(.codicon-settings-gear)').click();
  await page.locator('[data-settings-tab=mcp]').click();
  const panel = page.locator('[data-panel=mcp]');
  await panel.getByRole('combobox').press('ArrowDown');
  const menu = panel.getByRole('listbox');
  await expect(menu).toBeVisible();
  const bounds = await panel.boundingBox();
  const box = await menu.boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(bounds!.y);
  expect(box!.y + box!.height).toBeLessThanOrEqual(bounds!.y + bounds!.height);
  await page.keyboard.press('End');
  await expect(menu.getByRole('option').last()).toBeInViewport();
  await page.keyboard.press('Enter');
  await expect(panel.getByRole('combobox')).toBeFocused();
});
