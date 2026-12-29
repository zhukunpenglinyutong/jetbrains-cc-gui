import { expect, test, type Page } from '@playwright/test';
import { scenarios } from '../src/components/settings/preview/catalog';
import zh from '../src/i18n/locales/zh.json' with { type: 'json' };
import { APP_VERSION } from '../src/version/version';

test.describe.configure({ mode: 'parallel' });

test.beforeEach(async ({ page }, info) => {
  test.skip(info.project.name !== 'chromium-desktop', 'Exercises explicit tool window widths');
  await page.addInitScript(version => {
    localStorage.setItem('language', 'zh');
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('theme', 'dark');
    window.sendToJava = message => {
      if (message.startsWith('get_hooks:')) {
        const { requestId } = JSON.parse(message.slice('get_hooks:'.length));
        queueMicrotask(() => window.updateHooks?.(JSON.stringify({
          requestId, schemaVersion: 1, readOnly: false, sources: [], capabilities: [],
          items: [{
            sourceId: 'example', provider: 'claude', scope: 'GLOBAL', event: 'PreToolUse', matcher: 'Bash',
            command: 'check', enabled: true, managedToggleSupported: true, rawLocation: 'demo/settings.json',
            format: 'claude-settings-json', revision: '1:1', validationIssues: [],
          }],
        })));
      }
      if (message.startsWith('get_cli_status:')) {
        queueMicrotask(() => window.updateCliStatus?.(JSON.stringify({
          gemini: { id: 'gemini', installed: true, version: '1.3.5', path: '/usr/local/bin/agy' },
          dsh: { id: 'dsh', installed: true, version: '0.3.0', path: '/usr/local/bin/dsh' },
        })));
      }
      if (message === 'get_dsh_status') {
        queueMicrotask(() => window.updateDshStatus?.(JSON.stringify({ success: true, installed: true, hostRunning: false })));
      }
      if (message === 'set_selection_floating_toolbar:true' || message === 'set_selection_floating_toolbar:false') {
        sessionStorage.setItem('fixtureToolbar', message.split(':')[1]);
      }
      if (message === 'get_selection_floating_toolbar:' || message.startsWith('set_selection_floating_toolbar:')) {
        queueMicrotask(() => window.onSelectionFloatingToolbarChanged?.(sessionStorage.getItem('fixtureToolbar') === 'true'));
      }
      // Background catalog reads and the chat queue's bind retry run independently.
      if (!message.startsWith('get_') && !message.startsWith('heartbeat:') && !message.startsWith('queue_recovery:{"action":"bind"')) {
        sessionStorage.setItem('bridgeWrites', (sessionStorage.getItem('bridgeWrites') ?? '') + message);
      }
    };
  }, APP_VERSION);
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

async function openSettings(page: Page, width: number) {
  await page.setViewportSize({ width, height: 734 });
  await page.goto('/');
  await page.addStyleTag({ content: '#__vconsole { display:none!important; }' });
  await page.locator('.header button:has(.codicon-settings-gear)').click();
}

async function openBehavior(page: Page, width: number) {
  await openSettings(page, width);
  await page.locator('[data-basic-tab=behavior]').click();
  await expect(page.locator('[data-setting=stream]')).toBeVisible();
}

test('settings opens on Appearance', async ({ page }) => {
  await openSettings(page, 400);
  await expect(page.locator('[data-basic-tab=appearance]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByText(zh.settings.basic.theme.label, { exact: true })).toBeVisible();
});

test('selection toolbar is searchable, persists in Behavior and follows the IDE menu', async ({ page }, info) => {
  await openSettings(page, 400);
  await page.keyboard.press('Control+k');
  await page.getByRole('searchbox').fill('悬浮弹窗');
  const row = page.locator('[data-setting=selectionToolbar]');
  const toggle = row.getByRole('checkbox', { name: zh.preview.selectionToolbar.name });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await row.locator('label').click();
  await expect(toggle).toBeChecked();
  expect((await snapshot(page)).writes).toContain('set_selection_floating_toolbar:true');

  await openBehavior(page, 400);
  await expect(toggle).toBeChecked();
  await page.evaluate(() => {
    sessionStorage.setItem('fixtureToolbar', 'false');
    window.onSelectionFloatingToolbarChanged?.(false);
  });
  await expect(toggle).not.toBeChecked();
  expect((await snapshot(page)).writes).not.toContain('set_selection_floating_toolbar:false');
  await row.evaluate(el => el.scrollIntoView({ block: 'center' }));
  await page.screenshot({ path: info.outputPath('selection-toolbar.png') });
  await row.locator('[data-preview]').click();
  await expect(page.locator('dialog .sp-selection-toolbar')).toBeVisible();
  await page.screenshot({ path: info.outputPath('selection-toolbar-preview.png') });
  await page.keyboard.press('Escape');
  await expect(toggle).not.toBeChecked();
});

test('the cross closes both empty and populated searches and restores the current tab', async ({ page }) => {
  await openBehavior(page, 400);
  const trigger = page.getByRole('button', { name: zh.preview.search });
  const search = page.getByRole('searchbox');
  for (const query of [zh.settings.basic.theme.label, '']) {
    await trigger.click();
    await expect(search).toHaveValue('');
    if (query) await search.fill(query);
    await page.getByRole('button', { name: zh.chat.search.close, exact: true }).click();
    await expect(search).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await expect(page.locator('[data-basic-tab=behavior]')).toHaveAttribute('aria-pressed', 'true');
  }
});

test('history actions fit on one line with a three-digit count', async ({ page }) => {
  await openSettings(page, 400);
  await page.evaluate(() => localStorage.setItem('chat-input-history', JSON.stringify(
    Array.from({ length: 121 }, (_, i) => 'entry ' + i)
  )));
  await page.locator('[data-settings-tab=other]').click();
  const labels = zh.settings.other.historyCompletion;
  await page.getByRole('button', { name: labels.manageHistory }).click();
  const actions = page.getByRole('group', { name: labels.manageHistory });
  await expect(actions).toContainText('(121)');
  await expect(actions.getByRole('button')).toHaveCount(3);
  for (const width of [400, 360, 320]) {
    await page.setViewportSize({ width, height: 734 });
    expect(await actions.evaluate(bar => {
      const buttons = [...bar.querySelectorAll('button')];
      return bar.scrollWidth <= bar.clientWidth && buttons.every(button => {
        const label = button.querySelector('span')!;
        const range = document.createRange();
        range.selectNodeContents(label);
        return range.getClientRects().length === 1 && label.scrollWidth <= label.clientWidth
          && button.scrollWidth <= button.clientWidth;
      });
    }), `history actions at ${width}px`).toBe(true);
  }
  await page.setViewportSize({ width: 270, height: 734 });
  for (const name of [labels.add, labels.clearLow + ' (121)', labels.clearAll]) {
    const button = actions.getByRole('button', { name, exact: true });
    await expect(button.locator('svg')).toBeVisible();
    await expect(button).toBeInViewport({ ratio: 1 });
  }
  await expect(actions).toHaveText('(121)', { useInnerText: true });
});

async function snapshot(page: Page) {
  return page.evaluate(() => ({
    storage: { ...localStorage },
    writes: sessionStorage.getItem('bridgeWrites'),
    settings: [...document.querySelectorAll<HTMLInputElement>('[data-setting] input')].map(el => [el.checked, el.value]),
  }));
}

for (const width of [320, 360, 400]) {
  for (const theme of ['dark', 'light']) {
    test(`all previews are isolated and stable at ${width}px in ${theme}`, async ({ page }, info) => {
      test.setTimeout(120_000);
      await openBehavior(page, width);
      await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
      await page.mouse.move(0, 0);
      await page.screenshot({ path: info.outputPath('behavior.png') });
      await expect(page.locator('table input[type=checkbox]')).toHaveCount(6);
      expect(await page.locator('[data-panel=basic]').evaluate(el =>
        [...el.querySelectorAll('section,table,button,[data-setting]')].every(node => node.scrollWidth <= node.clientWidth + 1)
      )).toBe(true);

      const dialog = page.locator('dialog.sp-dialog');
      const modal = dialog.locator('.sp-modal');
      await page.keyboard.press('Control+k');
      const search = page.getByRole('searchbox');
      for (const id of Object.values(scenarios).flat()) {
        await test.step(id, async () => {
          await search.fill(zh.preview[id].name);
          const trigger = page.locator('[data-preview="' + id + '"]');
          await trigger.scrollIntoViewIfNeeded();
          const before = await snapshot(page);
          await trigger.click();
          await expect(dialog).toHaveAttribute('data-sample', id);
          await expect(dialog.locator('h2')).toHaveText(/.+/);
          if (id === 'askSound' || id === 'doneSound' || id === 'quiet') {
            await expect(dialog.getByRole('combobox')).toBeVisible();
          }
          const tabs = dialog.locator('.sp-tabs button');
          if (await tabs.count() === 2) {
            const original = await modal.boundingBox();
            const result = dialog.locator('[aria-hidden=false] [role=status]');
            const on = await result.innerText();
            await tabs.first().click();
            expect(await result.innerText()).not.toEqual(on);
            expect(await modal.boundingBox()).toEqual(original);
            await tabs.last().click();
            await dialog.locator('[data-replay]').click();
            await expect(dialog.locator('[aria-hidden=false] .sp-scene')).not.toBeEmpty();
          } else if (id === 'scope') {
            for (const button of await tabs.all()) await button.click();
          } else if (id === 'shortcut' || id === 'reviewKey') {
            await dialog.getByRole('textbox').press('Enter');
            await expect(dialog.getByRole('status')).toHaveText(id === 'shortcut' ? zh.preview.sent : zh.preview.saved);
          } else {
            await dialog.getByRole('button', { name: zh.preview.timeout }).click();
            await dialog.getByRole('button', { name: zh.preview.retry }).click();
          }
          expect(await dialog.evaluate(el =>
            [...el.querySelectorAll('.sp-body,.sp-modal,.sp-scene,footer,header')].every(node => node.scrollWidth <= node.clientWidth + 1)
          )).toBe(true);
          expect(await dialog.locator('svg').evaluateAll(nodes => nodes.every(svg => svg.childElementCount > 0))).toBe(true);
          await page.keyboard.press('Escape');
          await expect(dialog).toHaveCount(0);
          await expect(trigger).toBeFocused();
          expect(await snapshot(page)).toEqual(before);
        });
      }
    });
  }
}

test('real controls, keyboard, drafts, sound and scroll stay independent', async ({ page }) => {
  await openBehavior(page, 320);
  const dialog = page.locator('dialog.sp-dialog');
  const shortcut = page.locator('[data-setting=shortcut]');
  await shortcut.locator('[data-preview]').press('Enter');
  await dialog.locator('[aria-pressed=false]').click();
  await dialog.getByRole('textbox').press('Enter');
  await expect(dialog.getByRole('status')).toHaveText(zh.preview.break);
  await dialog.getByRole('textbox').press('Control+Enter');
  await expect(dialog.getByRole('status')).toHaveText(zh.preview.sent);
  await dialog.getByRole('button', { name: zh.preview.ok }).click();
  await expect(shortcut.getByRole('button', { name: 'Enter', exact: true })).toHaveAttribute('aria-pressed', 'true');

  const trigger = page.locator('[data-preview=commit]');
  const scroll = () => trigger.evaluate(button => button.closest('section')!.parentElement!.scrollTop);
  await trigger.evaluate(el => el.scrollIntoView({ block: 'center' }));
  const original = await scroll();
  expect(original).toBeGreaterThan(0);
  const before = await snapshot(page);
  await trigger.click();
  await dialog.getByRole('button', { name: zh.preview.commit.name }).click();
  const draft = dialog.getByRole('textbox');
  await expect(draft).toHaveValue(/fix\(auth\)/);
  await draft.fill('editable draft');
  await dialog.getByRole('button', { name: zh.preview.off }).click();
  await expect(draft).toHaveValue('editable draft');
  await page.keyboard.press('r');
  await expect(draft).toHaveValue('');
  await dialog.click({ position: { x: 2, y: 2 } });
  await expect(trigger).toBeFocused();
  expect(await scroll()).toBe(original);

  await page.locator('[data-preview=ask]').click();
  await dialog.getByRole('button', { name: zh.preview.audio }).click();
  await dialog.getByRole('combobox').click();
  await dialog.getByRole('option').nth(1).click();
  const heard = page.evaluate(() => new Promise<boolean>(resolve => {
    const originalPlay = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      this.addEventListener('error', () => resolve(false), { once: true });
      this.addEventListener('playing', () => resolve(this.src.startsWith('data:audio/')), { once: true });
      return originalPlay.call(this);
    };
  }));
  await dialog.getByRole('button', { name: zh.preview.listen }).click();
  expect(await heard).toBe(true);
  await page.keyboard.press('Escape');
  expect(await snapshot(page)).toEqual(before);

  const stream = page.locator('[data-setting=stream] input');
  const checked = await stream.isChecked();
  await stream.click();
  await expect(stream).toBeChecked({ checked: !checked });
  await expect(dialog).toHaveCount(0);
  expect((await snapshot(page)).writes).toContain('set_streaming_enabled');
});

test('animation replay, focus loop and the scrollable body work in a short tool window', async ({ page }) => {
  await openBehavior(page, 320);
  await page.setViewportSize({ width: 320, height: 340 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.locator('[data-preview=stream]').click();
  const dialog = page.locator('dialog.sp-dialog');
  const first = dialog.locator('header button');
  const last = dialog.locator('footer button');
  await expect(first).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(last).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(first).toBeFocused();
  await page.keyboard.press('r');
  const letters = dialog.locator('[aria-hidden=false] .sp-letter');
  await expect(dialog.locator('.sp-lead')).toHaveCSS('opacity', '0');
  await expect(letters.first()).toHaveCSS('opacity', '1');
  await expect(letters.last()).toHaveCSS('opacity', '0');
  await expect(letters.last()).toHaveCSS('opacity', '1');
  await dialog.locator('.sp-tabs button').first().click();
  await expect(dialog.locator('[aria-hidden=false] .sp-letter')).toHaveCount(0);
  await expect(dialog.locator('[aria-hidden=false] .sp-arrive')).toHaveText(zh.preview.answer);
  const body = dialog.locator('.sp-body');
  expect(await body.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect(first).toBeInViewport();
  await expect(last).toBeInViewport();
  await first.click();
  await expect(page.locator('[data-preview=stream]')).toBeFocused();
});

test('direct panel entries open local simulations and search navigates to fields', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('model-selection-state', JSON.stringify({
    provider: 'codex', codexModel: 'gpt-5.5', reasoningEffort: 'high',
  })));
  await openBehavior(page, 320);
  const dialog = page.locator('dialog.sp-dialog');
  const open = async (id: string) => {
    const trigger = page.locator('[data-preview="' + id + '"]').first();
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(dialog).toHaveAttribute('data-sample', id);
  };
  const close = async () => {
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  };
  const panel = async (key: string) => page.locator('[data-settings-tab="' + key + '"]').click();
  await open('confirm');
  await dialog.getByRole('button', { name: zh.preview.cancel }).click();
  await expect(dialog.getByRole('status')).toHaveText(zh.preview.cancelled);
  await close();
  await open('diff');
  const disclosure = dialog.getByRole('button', { expanded: true });
  await disclosure.click();
  await expect(dialog.getByRole('button', { expanded: false })).toBeVisible();
  await close();
  for (const [tab, field] of [['environment', zh.settings.basic.nodePath.label], ['appearance', zh.settings.basic.language.label]]) {
    await page.keyboard.press('Control+k');
    await page.getByRole('searchbox').fill(field);
    await page.getByRole('button', { name: new RegExp(field) }).first().click();
    await expect(page.locator('[data-basic-tab="' + tab + '"]')).toHaveAttribute('aria-pressed', 'true');
  }
  await open('wall');
  await close();
  await panel('other');
  await open('suggest');
  const input = dialog.getByRole('textbox');
  await input.press('Tab');
  await expect(input).toHaveValue(zh.preview.prefix + zh.preview.suffix);
  await close();
  await panel('pets');
  const before = await snapshot(page);
  await open('remove');
  await dialog.getByRole('button', { name: zh.preview.delete, exact: true }).click();
  await expect(dialog.getByRole('status')).toHaveText(zh.preview.deleted);
  await close();
  expect(await snapshot(page)).toEqual(before);
  await page.locator('#pet-tab-bubble').click();
  await open('background');
  await close();
  await panel('providers');
  await page.getByRole('tab', { name: /CLI/ }).first().click();
  for (const id of ['updates', 'visible']) {
    await open(id);
    await close();
  }
  await page.getByRole('button', { name: /^Antigravity CLI/ }).click();
  await open('idle');
  await close();
  await page.locator('[aria-controls=dsh-more-menu]').click();
  await open('dsh');
  await close();
  await expect(page.locator('[data-preview=dsh]')).toBeFocused();
  await page.keyboard.press('Escape');
  await panel('hooks');
  await page.locator('[data-panel=hooks]').getByText('check', { exact: true }).click();
  await open('hook');
  await close();
  await expect(page.locator('[data-preview=hook]')).toBeFocused();
  await expect(page.locator('[role=dialog]')).toHaveCount(0);
  for (const [tab, id] of [['permissions', 'scope'], ['promptEnhancer', 'enhance'], ['commit', 'commit']]) {
    await panel(tab);
    await open(id);
    await close();
  }
});

test('larger text and Ctrl shortcuts fit a 320px tool window', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('fontSizeLevel', '6');
    Object.defineProperty(navigator, 'platform', { value: 'Win32' });
  });
  await openBehavior(page, 320);
  await expect(page.locator('[data-setting=shortcut]')).toContainText('Ctrl Enter');
  for (const id of ['shortcut', 'reviewKey', 'commit', 'permission', 'history', 'scope'] as const) {
    await page.keyboard.press('Control+k');
    await page.getByRole('searchbox').fill(zh.preview[id].name);
    await page.locator('[data-preview="' + id + '"]').click();
    const dialog = page.locator('dialog.sp-dialog');
    await expect(dialog.locator('footer button')).toBeInViewport();
    expect(await dialog.locator('.sp-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
  }
});
