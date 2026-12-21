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
  await page.getByText('MCP Servers', { exact: true }).first().click();
  await page.locator('.mcp-settings-section button:has(.codicon-edit)').first().click();
  const editor = page.locator('.mcp-server-dialog textarea');
  await expect(editor).toBeVisible();
  await page.evaluate(() => window.updateMcpServers?.(JSON.stringify([{
    id: 'a', sourceScope: 'global', sourceToken: 'profile-b', server: { command: 'one' },
  }]), 'profile-b'));
  const save = page.locator('.mcp-server-dialog .btn-primary');
  await save.click();
  const request = await page.evaluate(() => JSON.parse(sessionStorage.getItem('test-mcp-save') ?? 'null'));
  expect(request).toMatchObject({
    sourceToken: 'profile-a', originalSpec: { command: 'one', name: 'Pretty' },
    server: { command: 'one', name: 'Pretty' },
  });
  const draft = (await editor.inputValue()).replace('one', 'two');
  await editor.fill(draft);
  await page.evaluate(requestId => window.onMcpMutationResult?.(JSON.stringify({ requestId, ok: true })), request.requestId);
  await expect(save).toBeEnabled();
  await expect(editor).toHaveValue(draft);
});
