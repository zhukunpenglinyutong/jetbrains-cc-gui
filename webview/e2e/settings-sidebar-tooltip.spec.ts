import { expect, test, type Locator, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

test.setTimeout(60_000);

const WCAG_AA_TEXT_CONTRAST = 4.5;

function relativeLuminance(cssColor: string): number {
  const channels = cssColor.match(/[\d.]+/g)!.slice(0, 3).map(Number);
  const [r, g, b] = channels.map((channel) => {
    const value = channel / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(first: string, second: string): number {
  const [darker, lighter] = [relativeLuminance(first), relativeLuminance(second)].sort((a, b) => a - b);
  return (lighter + 0.05) / (darker + 0.05);
}

async function openSettings(page: Page, theme: 'light' | 'dark') {
  await page.addInitScript(({ appVersion, theme }) => {
    localStorage.setItem('lastSeenChangelogVersion', appVersion);
    localStorage.setItem('language', 'en');
    localStorage.setItem('theme', theme);
    (window as unknown as { sendToJava: (message: string) => void }).sendToJava = () => {};
  }, { appVersion: APP_VERSION, theme });
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await page.getByRole('button', { name: 'Settings', exact: true }).click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
}

test('hovering the padding of a settings tab animates its icon without selecting the tab', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'Runs at one fixed collapsed viewport');
  await page.setViewportSize({ width: 360, height: 720 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openSettings(page, 'dark');

  const prompts = page.locator('[data-settings-tab="prompts"]');
  const pencil = prompts.locator('svg [data-l="pencil"]').last();
  const pencilY = () => pencil.evaluate(el => el.getBoundingClientRect().y);
  const start = await pencilY();
  await prompts.hover({ position: { x: 5, y: 8 } });
  await expect.poll(async () => Math.abs(await pencilY() - start)).toBeGreaterThan(0.1);
  await expect(page.locator('[data-settings-tab="basic"]')).toHaveAttribute('aria-current', 'page');
});

test('settings icons stay still outside the sidebar, including reused navigation icons', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'Runs at one fixed collapsed viewport');
  await page.setViewportSize({ width: 400, height: 720 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openSettings(page, 'dark');

  // Kubai writes motion directly to SVG paths and groups on animation frames.
  const expectStill = async (icon: Locator) => {
    const before = await icon.innerHTML();
    await icon.hover();
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    expect(await icon.innerHTML(), icon.toString()).toBe(before);
  };

  const search = page.getByRole('button', { name: 'Search settings' });
  await expectStill(search.locator('svg'));
  await page.locator('[data-basic-tab="behavior"]').click();
  const panel = page.locator('[data-panel="basic"]');
  await expectStill(panel.locator('h3 svg').first());
  const preview = panel.locator('[data-preview="shortcut"]');
  await expectStill(preview.locator('svg'));
  await preview.click();
  await expectStill(page.locator('dialog.sp-dialog header button svg'));
  await page.keyboard.press('Escape');
  await search.click();
  await page.getByRole('searchbox').fill('Prompt Library');
  await expectStill(panel.getByRole('button', { name: 'Prompt Library' }).locator('svg'));
});

test('the compact navigation stays in place when entering and leaving Usage', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'Exercises explicit tool window widths');
  await page.setViewportSize({ width: 400, height: 720 });
  await openSettings(page, 'dark');
  const usage = page.locator('[data-settings-tab="usage"]');
  const basic = page.locator('[data-settings-tab="basic"]');
  const geometry = () => page.locator('[data-settings-tab]').evaluateAll(tabs =>
    tabs.map(tab => [tab, tab.querySelector('svg')!].map(el => {
      const { x, y, width, height } = el.getBoundingClientRect();
      return { x, y, width, height };
    })),
  );
  for (const width of [400, 1040, 320, 360]) {
    await page.setViewportSize({ width, height: 720 });
    await expect.poll(() => usage.evaluate(el => el.clientWidth > 100)).toBe(width >= 900);
    const before = await geometry();
    expect(before[0][1].width).toBeCloseTo(14.4, 1);
    await usage.click();
    await expect(page.locator('[data-panel="usage"] .usageRoot')).toBeVisible();
    expect(await geometry()).toEqual(before);
    await basic.click();
    await expect(page.locator('[data-panel="basic"]')).toBeVisible();
    expect(await geometry()).toEqual(before);
  }
});

for (const theme of ['light', 'dark'] as const) {
  test(`collapsed sidebar tooltip text is readable in the ${theme} theme`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium-desktop', 'Runs at one fixed collapsed viewport');
    // Narrower than AUTO_COLLAPSE_THRESHOLD, so the sidebar only shows icons.
    await page.setViewportSize({ width: 640, height: 720 });
    await openSettings(page, theme);

    await page.getByRole('button', { name: 'Provider Management', exact: true }).hover();

    const tooltip = page.getByRole('tooltip');
    await expect(tooltip).toHaveText('Provider Management');

    const colors = await tooltip.evaluate((element) => {
      const style = getComputedStyle(element);
      return { text: style.color, background: style.backgroundColor };
    });
    expect(contrastRatio(colors.text, colors.background)).toBeGreaterThanOrEqual(WCAG_AA_TEXT_CONTRAST);
  });
}
