import { expect, test, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

const noticeLock = 'codex-cli-notices:v1';
const warning = (channelId: string) => JSON.stringify({
  kind: 'nativeWarning', channelId, sessionEpoch: channelId, rootThreadId: null,
  payload: { method: 'cliVersionOutdated', version: '0.153.4', minimumVersion: '0.160.0',
    message: 'Codex CLI 0.153.4 is outdated.' },
});
const notices = (page: Page) => page.locator('.toast-warning .toast-message').filter({ hasText: '0.153.4' });
const emit = (page: Page, id: string) => page.evaluate(json => window.onCodexRuntimeEvent!(json), warning(id));

test.beforeEach(async ({ context }) => {
  await context.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'codex', codexModel: 'gpt-6.1' }));
    window.sendToJava = () => {};
  }, APP_VERSION);
});

async function openChat(page: Page) {
  await page.goto('/');
  await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', 'codex');
}

// Playwright's headless pages are normally all visible.
async function setHidden(page: Page, hidden: boolean) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

test('concurrent chat pages share one visible CLI notice', async ({ context, page }) => {
  const other = await context.newPage();
  await Promise.all([openChat(page), openChat(other)]);
  // Queue both deliveries behind the same lock without depending on a particular CPU schedule.
  await page.evaluate(name => new Promise<void>(ready => {
    void navigator.locks.request(name, () => new Promise<void>(release => {
      window.addEventListener('release-notice-lock', () => release(), { once: true });
      ready();
    }));
  }), noticeLock);
  await Promise.all([emit(page, 'A'), emit(other, 'B')]);
  await expect.poll(() => page.evaluate(async name =>
    (await navigator.locks.query()).pending?.filter(l => l.name === name).length, noticeLock)).toBe(2);
  await page.evaluate(() => window.dispatchEvent(new Event('release-notice-lock')));
  await page.evaluate(name => navigator.locks.request(name, () => {}), noticeLock);
  expect(await notices(page).count() + await notices(other).count()).toBe(1);
});

test('clearing a session in the warning batch leaves another page eligible', async ({ context, page }) => {
  await openChat(page);
  await page.evaluate(json => {
    const token = 'backend:notice-transition';
    window.sessionTransitionStarted!('other', '', token);
    window.onCodexRuntimeEvent!(json);
    window.clearMessages!('9', token);
  }, warning('A'));
  const other = await context.newPage();
  await openChat(other);
  await emit(other, 'B');
  await expect(notices(other)).toHaveText(/0\.160\.0/);
  await expect(notices(page)).toHaveCount(0);
});

test('a hidden chat defers to a visible chat and rechecks the notice on return', async ({ context, page }) => {
  await openChat(page);
  const other = await context.newPage();
  await openChat(other);
  await setHidden(page, true);
  await emit(page, 'A');
  await emit(other, 'B');
  await expect(notices(other)).toBeVisible();
  await setHidden(page, false);
  await page.evaluate(name => navigator.locks.request(name, () => {}), noticeLock);
  await expect(notices(page)).toHaveCount(0);
});

test('a chat hidden during the first paint retries when it becomes visible', async ({ page }) => {
  await openChat(page);
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('.toast-warning')) return;
      observer.disconnect();
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    observer.observe(document.querySelector('.toast-container')!, { childList: true });
  });
  await emit(page, 'A');
  await page.waitForFunction(() => document.hidden);
  await page.evaluate(name => navigator.locks.request(name, () => {}), noticeLock);
  expect(await page.evaluate(key => localStorage.getItem(key), noticeLock)).toBeNull();
  await setHidden(page, false);
  await expect(notices(page)).toBeVisible();
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), noticeLock))
    .toBe('["0.153.4/0.160.0"]');
});

test('a runtime reset retires a deferred notice without consuming it', async ({ page }) => {
  await openChat(page);
  await setHidden(page, true);
  await emit(page, 'A');
  await page.evaluate(() => window.onCodexRuntimeEvent!(JSON.stringify({ kind: 'runtimeReset' })));
  await setHidden(page, false);
  await page.evaluate(name => navigator.locks.request(name, () => {}), noticeLock);
  await expect(notices(page)).toHaveCount(0);
  await emit(page, 'B');
  await expect(notices(page)).toBeVisible();
});
