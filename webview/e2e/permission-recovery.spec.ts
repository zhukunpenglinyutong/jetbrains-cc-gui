import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

type RecoveryWindow = Window & { sent: string[]; snapshotDelivered?: boolean; modeDelivered?: boolean };

for (const provider of ['opencode', 'grok', 'kimi']) {
  test(`${provider} recovery replaces another tab's Full Auto before the first send`, async ({ page }) => {
    await page.addInitScript(({ provider, version }) => {
      const key = (provider === 'opencode' ? 'openCode' : provider) + 'PermissionMode';
      localStorage.setItem('language', 'en');
      localStorage.setItem('lastSeenChangelogVersion', version);
      localStorage.setItem('model-selection-state', JSON.stringify({ provider, [key]: 'bypassPermissions' }));
      window.__INITIAL_TAB_PROVIDER__ = provider;
      window.__CCGUI_PAGE_CONTEXT_READY__ = true;
      window.__CCGUI_RECOVERY_RELOAD__ = true;
      window.__CCGUI_RECOVERY_STATE_APPLIED__ = false;
      const bridge = window as RecoveryWindow;
      bridge.sent = [];
      window.sendToJava = message => {
        bridge.sent.push(message);
        setTimeout(() => {
          if (message.startsWith('frontend_ready:')) {
            window.applyBackendTabState?.(JSON.stringify({ provider, permissionMode: 'default' }));
            window.onModeReceived?.('default');
            bridge.snapshotDelivered = true;
          } else if (message.startsWith('get_mode:')) {
            window.onModeReceived?.('default');
            bridge.modeDelivered = true;
          } else if (message.startsWith('get_dependency_status:')) {
            const installed = { status: 'installed', meetsMinimumVersion: true };
            window.updateDependencyStatus?.(JSON.stringify({ 'claude-sdk': installed, 'codex-sdk': installed }));
          }
        }, 0);
      };
    }, { provider, version: APP_VERSION });

    await page.goto('/');
    await page.waitForFunction(() => (window as RecoveryWindow).snapshotDelivered && (window as RecoveryWindow).modeDelivered);
    await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', provider);
    const input = page.locator('.input-editable');
    await input.fill('Check the restored permissions');
    await input.press('Enter');
    const sent = () => page.evaluate(() => (window as RecoveryWindow).sent.filter(line => line.startsWith('send_message:')));
    await expect.poll(sent).toHaveLength(1);
    expect(JSON.parse((await sent())[0].slice('send_message:'.length)).permissionMode).toBe('default');
  });
}

for (const provider of ['codex', 'gemini']) {
  test(`switching to ${provider} after Claude recovery keeps Full Auto scoped to Claude`, async ({ page }) => {
    await page.addInitScript(({ provider, version }) => {
      localStorage.setItem('language', 'en');
      localStorage.setItem('lastSeenChangelogVersion', version);
      localStorage.setItem('model-selection-state', JSON.stringify({
        provider, codexPermissionMode: 'default', geminiPermissionMode: 'default',
      }));
      // A reloaded document still has the original HTML when the IDE replays the current tab.
      window.__INITIAL_TAB_PROVIDER__ = provider;
      window.__CCGUI_PAGE_CONTEXT_READY__ = true;
      window.__CCGUI_RECOVERY_RELOAD__ = true;
      window.__pendingBackendTabState = JSON.stringify({ provider: 'claude', permissionMode: 'bypassPermissions' });
      window.__pendingModeReceived = 'bypassPermissions';
      const bridge = window as RecoveryWindow;
      bridge.sent = [];
      window.sendToJava = message => {
        bridge.sent.push(message);
        const payload = message.slice(message.indexOf(':') + 1);
        if (message.startsWith('get_dependency_status:')) {
          const installed = { status: 'installed', meetsMinimumVersion: true };
          window.updateDependencyStatus?.(JSON.stringify({
            'claude-sdk': installed, 'codex-sdk': installed, 'gemini-sdk': installed,
          }));
        } else if (message.startsWith('get_session_suppliers:')) {
          window.onSessionSuppliers?.(JSON.stringify({ ...JSON.parse(payload), bindingToken: 'tab' }));
        } else if (message.startsWith('create_new_session:')) {
          const { transitionToken } = JSON.parse(payload);
          setTimeout(() => {
            window.sessionTransitionStarted?.('', '', transitionToken);
            window.clearMessages?.(undefined, transitionToken);
            window.historyLoadComplete?.(0, transitionToken);
          }, 0);
        }
      };
    }, { provider, version: APP_VERSION });

    await page.goto('/');
    const controls = page.locator('.button-area').first();
    await expect(controls).toHaveAttribute('data-provider', 'claude');
    await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
    await page.locator('.button-area-left .selector-button').nth(1).click();
    await page.locator(`[data-provider-id="${provider}"]`).click();
    const confirm = page.locator('.alert-dialog .confirm-button');
    if (await confirm.isVisible()) await confirm.click();
    await expect(controls).toHaveAttribute('data-provider', provider);

    const input = page.locator('.input-editable');
    await input.fill('Check the restored permissions');
    await input.press('Enter');
    const latest = (prefix: string) => page.evaluate(key =>
      (window as RecoveryWindow).sent.filter(line => line.startsWith(key)).at(-1), prefix);
    await expect.poll(() => latest('send_message:')).toBeTruthy();
    expect(await latest('set_mode:')).toBe('set_mode:default');
    const turn = JSON.parse((await latest('send_message:'))!.slice('send_message:'.length));
    expect(turn.permissionMode).toBe('default');
    if (provider === 'codex') expect(turn.codexSettings.sandboxSelection).not.toBe('danger-full-access');
  });
}
