import { readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

type PackagedWindow = Window & typeof globalThis & {
  __packagedBridgeEvents: string[];
  sendToJava: (message: string) => void;
};

// Test both the shared cache and the network fallback using the packaged resources.
const testPackagedTabs = (cacheMode: 'enabled' | 'unavailable' | 'write-denied') => test(`packaged chat tabs preserve input and lazy imports with cache ${cacheMode}`, async ({ context }, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium-desktop', 'JCEF resource startup is a desktop flow');
  const resources = path.resolve(process.cwd(), '../src/main/resources');
  const assets = path.join(resources, 'webview/assets');
  const html = await readFile(path.join(resources, 'html/claude-chat.html'), 'utf8');
  expect(Buffer.byteLength(html)).toBeLessThan(32_768);
  const errors: string[] = [];
  const loadedAssets: string[] = [];
  const startupMs: number[] = [];
  let entryRequested!: () => void;
  const entryRequest = new Promise<void>((resolve) => { entryRequested = resolve; });
  let stylesheetReleased = false;
  let entryOverlappedStylesheet = false;

  // Mirror JCEF's binary resource handler: modules and styles are stored as
  // gzip and decompressed by Java before reaching Chromium at their stable URL.
  await context.route('https://cc-gui-webview.local/assets/**', async (route) => {
    const fileName = path.posix.basename(new URL(route.request().url()).pathname);
    if (/^index-.*\.js\.gz$/.test(fileName)) {
      entryOverlappedStylesheet ||= !stylesheetReleased;
      entryRequested();
    }
    if (/^index-.*\.css$/.test(fileName)) {
      // A deferred module waits for CSS; holding CSS reveals that startup waterfall.
      await Promise.race([entryRequest, new Promise((resolve) => setTimeout(resolve, 1500))]);
      stylesheetReleased = true;
    }
    const compressed = fileName.endsWith('.js') || fileName.endsWith('.css');
    const stored = await readFile(path.join(assets, compressed ? `${fileName}.gz` : fileName));
    const body = compressed ? gunzipSync(stored) : stored;
    const mimeType = fileName.endsWith('.js') ? 'text/javascript'
      : fileName.endsWith('.css') ? 'text/css'
      : fileName.endsWith('.woff2') ? 'font/woff2'
      : fileName.endsWith('.ttf') ? 'font/truetype'
      : 'application/octet-stream';
    loadedAssets.push(fileName);
    await route.fulfill({
      status: 200,
      body,
      contentType: mimeType,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, max-age=31536000, immutable',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  });
  await context.route('**/packaged-webview', (route) => route.fulfill({
    contentType: 'text/html',
    body: html,
  }));
  await context.addInitScript(({ version, cacheMode }) => {
    if (cacheMode === 'unavailable') {
      Object.defineProperty(window, 'caches', {
        value: { open: () => Promise.reject(new DOMException('Storage denied', 'SecurityError')) },
      });
    } else if (cacheMode === 'write-denied') {
      const open = caches.open.bind(caches);
      caches.open = async (name) => {
        const cache = await open(name);
        cache.put = () => Promise.reject(new DOMException('Storage full', 'QuotaExceededError'));
        return cache;
      };
    }
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'claude', claudeModel: 'claude-sonnet-4-6', claudePermissionMode: 'bypassPermissions',
    }));
    const bridge = window as PackagedWindow;
    bridge.__packagedBridgeEvents = [];
    localStorage.setItem('language', 'en');
    bridge.sendToJava = (message) => {
      if (message.startsWith('get_session_suppliers:')) {
        const request = JSON.parse(message.slice('get_session_suppliers:'.length));
        window.onSessionSuppliers?.(JSON.stringify({ ...request, bindingToken: 'test-chat', modelMappingEnv: {} }));
      }
      bridge.__packagedBridgeEvents.push(message);
      if (message.startsWith('usage_sync:')) {
        const { id, source } = JSON.parse(message.slice(message.indexOf(':') + 1));
        const attempts = bridge.__packagedBridgeEvents.filter(s => s.startsWith('usage_sync:')).length;
        const date = new Date();
        date.setMinutes(date.getMinutes() - date.getTimezoneOffset());
        const batch = Array.from({ length: 16 }, (_, index) => {
          const day = new Date(date.valueOf() - index * 86400000).toISOString().slice(0, 10);
          return (['Codex', 'Claude', 'Antigravity', 'DSH'] as const).map((name, i) =>
            [name, day + 'T12', ['gpt-5.4', 'claude-sonnet-4-6', 'gemini-4-carbon', 'deepseek-v4-pro'][i],
              'private-project', 123456 * (index + 1), 45678, 310000, 234, 12.53, 10] as const);
        }).flat();
        setTimeout(() => {
          window.onUsageStatistics?.(id, { phase: 'batch', batch: batch.map(r => [...r]) });
          window.onUsageStatistics?.(id, { phase: 'cached', updated: Date.now() });
          const phase = attempts === 1 || attempts === 5 ? 'read' : attempts === 2 ? 'error' : 'done';
          window.onUsageStatistics?.(id, { phase, updated: Date.now(), sources: {
            ...(!source && {
              Codex: { done: phase === 'read' ? 1 : 2, total: 2, failed: 0 },
              DSH: { done: phase === 'read' ? 0 : 2, total: 2, failed: 0 },
            }),
            ...(phase === 'error' && {
              Antigravity: { done: 4, total: 4, failed: 4 },
              OpenCode: { done: 1, total: 1, failed: 1 },
            }),
            ...(source && { [source]: { done: 1, total: 1, failed: 0 } }),
          } });
        }, 0);
      }
      if (message.startsWith('get_dependency_status:')) {
        setTimeout(() => {
          const callback = (window as unknown as Record<string, unknown>).updateDependencyStatus;
          if (typeof callback === 'function') {
            callback(JSON.stringify({
              'claude-sdk': { status: 'installed', meetsMinimumVersion: true },
              'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
            }));
          }
        }, 0);
      }
    };
  }, { version: APP_VERSION, cacheMode });

  if (cacheMode === 'enabled') {
    // Cached code is untrusted until checked against the bundled digest, even if its URL matches.
    const urls = [html.match(/https:\/\/cc-gui-webview\.local\/assets\/index-[\w-]+\.js\.gz/)![0],
      html.match(/https:\/\/cc-gui-webview\.local\/assets\/index-[\w-]+\.css/)![0]];
    await context.route('**/cache-seed', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
    const seed = await context.newPage();
    await seed.goto('/cache-seed');
    await seed.evaluate(async (urls) => {
      const cache = await caches.open('ccgui-webview-startup-v1');
      for (const url of urls) await cache.put(url, new Response('invalid cached resource'));
    }, urls);
    await seed.close();
    // Simultaneous cold restores should share one download before subsequent tabs reuse it.
    const coldTabs = await Promise.all([context.newPage(), context.newPage()]);
    await Promise.all(coldTabs.map(async (page) => {
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto('/packaged-webview');
      await expect.poll(() => page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
        .some((event) => event.startsWith('frontend_ready:')))).toBe(true);
      await page.close();
    }));
  }

  for (let tab = 0; tab < 2; tab++) {
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    const started = Date.now();
    await page.goto('/packaged-webview');
    await expect(page).toHaveTitle('Claude Chat Webview');
    await expect.poll(() => page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
      .some((event) => event.startsWith('frontend_ready:'))), { timeout: 15_000 }).toBe(true);
    const input = page.locator('.input-editable');
    await expect(input).toBeVisible();
    await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
    startupMs.push(Date.now() - started);

    if (tab === 1) {
      const mermaidFile = (await readdir(assets)).find((name) => /^mermaid\.core-.*\.js\.gz$/.test(name));
      expect(mermaidFile).toBeTruthy();
      const diagram = await page.evaluate(async (url) => {
        const module = await import(url);
        // Rollup can expose the package namespace under a generated named export.
        const candidates = Object.values(module).flatMap((value) => value
          && typeof value === 'object' && 'default' in value ? [value, value.default] : [value]);
        const mermaid = candidates.find((value) => value && typeof value === 'object'
          && 'initialize' in value && 'render' in value) as {
          initialize: (config: object) => void;
          render: (id: string, source: string) => Promise<{ svg: string }>;
        };
        mermaid.initialize({ startOnLoad: false, securityLevel: 'strict' });
        return (await mermaid.render('packaged-assets-smoke', 'graph TD; A-->B;')).svg;
      }, `https://cc-gui-webview.local/assets/${mermaidFile!.slice(0, -3)}`);
      expect(diagram).toContain('<svg');
    }
    await input.fill(`packaged tab ${tab + 1}`);
    await input.press('Enter');
    await expect.poll(() => page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
      .filter((event) => event.startsWith('send_message:')))).toHaveLength(1);
    await expect(input).toBeEmpty();

    if (tab === 1) {
      // This lazy chunk imports React from the entry module. Reopening it must
      // reuse the running app rather than evaluate a second entry/React copy.
      const back = page.locator('button:has(.codicon-arrow-left)');
      const usageTab = page.locator('[data-settings-tab=usage]');
      for (let visit = 0; visit < 2; visit++) {
        await page.locator('.header button:has(.codicon-settings-gear)').click();
        if (!visit) {
          await page.getByRole('button', { name: 'Community', exact: true }).click();
          await expect(page.getByRole('heading', { name: 'Community', exact: true })).toBeVisible();
          expect(await page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
            .filter(s => s.startsWith('usage_sync:')))).toEqual([]);
          expect(loadedAssets.some(s => s.startsWith('UsageStatistics-'))).toBe(false);
          const historyAssets = () => loadedAssets.filter(s => s.includes('changelog-history-'));
          await page.getByRole('button', { name: 'Version History', exact: true }).click();
          const notes = page.locator('.changelog-body');
          await expect(notes.locator('.changelog-content').first()).toBeVisible();
          expect(historyAssets()).toHaveLength(0);
          await page.getByRole('button', { name: 'Next version' }).click();
          await expect(notes.locator('.changelog-content').first()).toBeVisible();
          expect(historyAssets()).toHaveLength(1);
          await page.keyboard.press('ArrowRight');
          await expect(page.locator('.changelog-page-text')).toHaveText(/^3 \//);
          await expect(notes.locator('.changelog-content').first()).toBeVisible();
          expect(historyAssets()).toHaveLength(1);
          await page.keyboard.press('Escape');
          await expect(notes).toHaveCount(0);
        }
        await usageTab.click();
        const root = page.locator('.usageRoot');
        await expect(root.locator('.detailPanel')).toContainText('Daily');
        const click = (name: string) => root.getByRole('button', {name, exact: true}).first().click();
        const showSync = page.getByRole('button', { name: 'Show sync panel', exact: true });
        const syncPanel = root.locator('.syncSlot');
        const openShare = () => page.getByRole('button', { name: 'Share image', exact: true }).click();
        const share = root.locator('dialog.usageShare');
        const preview = share.locator('.posterPreview img');
        const ranges = share.locator('.posterPeriods');
        const selectRange = (name: string) => ranges.getByRole('button', {name, exact: true}).click();
        const tip = root.getByRole('tooltip');
        const checkTip = async (value: string) => {
          await expect(tip).toContainText(value);
          await expect(tip).toBeVisible();
          expect(await tip.evaluate(el => {
            const rect = el.getBoundingClientRect();
            return rect.left >= 0 && rect.top >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight;
          })).toBe(true);
        };
        if (!visit) {
          await expect(root.locator('.pct')).toHaveText('25%');
          await click('Pause');
          await click('Resume');
          await expect(syncPanel).toContainText('Partial failure');
          await expect(syncPanel.getByRole('button', { name: /Retry/ })).toHaveCount(0);
          await page.setViewportSize({width:320,height:900});
          await page.evaluate(() => window.applyIdeaLanguageConfig?.({language:'zh'}));
          await expect(syncPanel).toContainText('部分失败');
          expect(await syncPanel.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(50);
          await page.screenshot({ path: testInfo.outputPath('usage-warning.png') });
          await click('隐藏同步面板');
          await expect(syncPanel).toBeHidden();
          await expect(root.locator('.detailPanel')).toBeVisible();
          await page.screenshot({ path: testInfo.outputPath('usage-dismissed.png') });
          await page.locator('.usageActions button').first().hover();
          await checkTip('显示同步面板');
          await page.evaluate(() => window.applyIdeaLanguageConfig?.({language:'en'}));
          await showSync.click();
          await expect(syncPanel).toContainText('Partial failure');
          await syncPanel.locator('.disclosure').click();
          await expect(syncPanel.getByRole('button', { name: /Retry/ })).toHaveCount(2);
          expect(await root.locator('.viewport').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
          await click('Retry Antigravity');
          await expect(syncPanel.getByRole('button', { name: /Retry/ })).toHaveCount(1);
          await click('Retry OpenCode');
          await expect(root.locator('.status')).toContainText('Synced');
          await root.locator('.amount').hover();
          await checkTip((await root.locator('.amount').innerText()) + ' Token');
          await root.locator('.legend button').first().hover();
          await checkTip('Codex');
          await root.locator('.chartHead .iconBtn').hover();
          await checkTip('Expand trend');
          await click('Day');
          await expect(root.locator('.plot button')).toHaveCount(24);
          const noon = root.locator('.plot button').nth(12);
          await noon.hover();
          await checkTip('12:00');
          await expect(tip).toContainText('1.92M Token');
          await expect(tip).toContainText('Codex');
          await expect(tip.locator('b')).toHaveText(Array(4).fill('479.37K'));
          await expect(tip).toContainText('$50.12');
          await page.screenshot({path: testInfo.outputPath('usage-tip-hour.png')});
          await root.locator('.plot button').first().hover();
          await checkTip('00:00');
          await expect(tip).not.toContainText('Codex');
          await root.locator('.chartHead h3').hover();
          await expect(tip).toBeHidden();
          await noon.focus();
          await checkTip('12:00');
          await page.keyboard.press('Escape');
          await expect(tip).toBeHidden();
          await noon.click();
          await expect(root.locator('dialog')).toContainText('12:00');
          await expect(tip).toBeHidden();
          await page.keyboard.press('Escape');
          await click('Week');
          await expect(root.locator('tbody tr')).toHaveCount(7);
          await click('Custom');
          await expect(root.locator('input[type=date]')).toHaveCount(2);
          await click('Total');
          await root.locator('.legend button').first().click();
          await expect(root.locator('.filter')).toContainText('Codex');
          await root.locator('.plot button').last().hover();
          await checkTip('479.37K Token');
          await expect(tip).not.toContainText('Antigravity');
          await openShare();
          await selectRange('Week');
          await expect(preview).toHaveAttribute('alt', / · Codex\n5,948,152 Token · 70 chats/);
          await page.keyboard.press('Escape');
          await expect(root.locator('.filter')).toContainText('Codex');
          await root.locator('.legend button').first().click();
          await expect(root.locator('.filter')).toContainText('All sources');
          await root.locator('.chartHead .group button').last().click();
          await click('Expand trend');
          await expect(root.locator('dialog .plot')).toBeVisible();
          await root.locator('dialog .plot button').last().hover();
          await checkTip('$12.53');
          await expect(root.locator('dialog').getByRole('tooltip')).toBeVisible();
          await page.screenshot({path: testInfo.outputPath('usage-tip-dialog.png')});
          await page.keyboard.press('Escape');
          await expect(root.locator('dialog')).not.toBeVisible();
          await expect(tip).toBeHidden();
          await root.locator('.chartHead .group button').first().click();
          await expect(root.locator('tbody tr')).toHaveCount(16);
          for (const width of [320, 1280]) {
            await page.setViewportSize({width, height: 900});
            for (const theme of ['dark', 'light']) {
              await page.evaluate(value => document.documentElement.dataset.theme = value, theme);
              await root.evaluate(async el => {
                await Promise.all(el.getAnimations({subtree:true}).filter(a=>a instanceof CSSTransition).map(a=>a.finished.catch(()=>{})));
              });
              await expect.poll(() => root.locator('img').first().evaluate(el => (el as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
              await page.screenshot({path: testInfo.outputPath('usage-' + width + '-' + theme + '.png')});
              expect(await root.locator('.viewport').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
              if (width === 1280) {
                await root.locator('.sideStack .listItem').first().hover();
                await checkTip('gpt-5.4');
                await root.locator('.plot button').last().hover();
                await checkTip('1.92M Token');
                await root.locator('.chartHead h3').hover();
              }
            }
          }
          await page.setViewportSize({width:320,height:900});
          await page.evaluate(() => window.applyIdeaLanguageConfig?.({language:'zh'}));
          await expect(root.locator('footer')).toHaveText('本页设计参考了开源项目 TokenTracker。');
          const totalTokens = root.locator('button.amount');
          await expect(totalTokens).toHaveText('89.94M');
          await totalTokens.hover();
          await checkTip('切换 Token 数字格式');
          await totalTokens.click();
          await expect(totalTokens).toHaveText('8993.8万');
          await root.locator('.plot button').last().hover();
          await checkTip('191.7万 Token');
          await totalTokens.press('Enter');
          await expect(totalTokens).toHaveText('89,938,432');
          expect(await root.locator('.viewport').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
          await page.screenshot({path: testInfo.outputPath('usage-full-tokens-zh.png')});
          await totalTokens.click();
          await expect(totalTokens).toHaveText('89.94M');
          await root.locator('.plot button').last().hover();
          await checkTip('40 次对话');
          await page.screenshot({path:testInfo.outputPath('usage-tip-zh.png')});
          await root.locator('.disclosure').click();
          await page.screenshot({path:testInfo.outputPath('usage-zh.png')});
          const day = root.locator('.heat button:enabled').last();
          await day.hover();
          await checkTip('1.92M Token');
          await expect(tip).toContainText('40 次对话');
          await page.screenshot({path:testInfo.outputPath('usage-tip-heat.png')});
          await root.locator('.viewport').evaluate(el => el.scrollBy(0, -50));
          await expect(tip).toBeHidden();
          await root.locator('.scale i').first().hover();
          await checkTip('0 Token');
          await page.evaluate(() => window.applyIdeaLanguageConfig?.({language:'en'}));
          await click('3D');
          await expect(root.locator('.heat3d')).toBeVisible();
          const block = root.locator('.heat3d [role=button]').last();
          await block.locator('path').last().hover();
          await checkTip('1.92M Token');
          await page.screenshot({path:testInfo.outputPath('usage-tip-3d.png')});
          await block.focus();
          await page.keyboard.press('Enter');
          await expect(root.locator('dialog')).toBeVisible();
          await page.keyboard.press('Escape');
          await click('Projects');
          await root.locator('tbody tr').first().hover();
          await checkTip('private-project');
          await root.locator('tbody tr').first().click();
          await expect(root.locator('dialog')).toContainText('private-project');
          await page.keyboard.press('Escape');
          await click('Analysis');
          await root.locator('.analysis .listItem').first().hover();
          await checkTip('Input');
          await expect(tip).toContainText('67.16M Token');
          await root.locator('.detailPanel .iconBtn').hover();
          await checkTip('Export CSV');
          await click('Export CSV');
          await expect(preview).toBeVisible();
          await expect(share.getByRole('switch')).toHaveCount(0);
          await expect(share.getByRole('checkbox')).toHaveCount(0);
          await expect(preview).toHaveAttribute('alt', /89,938,432 Token · 640 chats/);
          await expect(preview).not.toHaveAttribute('alt', /private-project/);
          await expect(share).not.toContainText('private-project');
          await expect(ranges.getByRole('button')).toHaveText(['Day', 'Week', 'Month', 'Total']);
          await expect(ranges.getByText('Total')).toHaveAttribute('aria-pressed', 'true');
          const total = await preview.getAttribute('src');
          await selectRange('Day');
          await expect(preview).toHaveAttribute('alt', /1,917,472 Token · 40 chats/);
          expect(await preview.getAttribute('src') !== total).toBe(true);
          await selectRange('Month');
          const dayOfMonth = await page.evaluate(() => new Date().getDate());
          await expect(preview).toHaveAttribute('alt', new RegExp(' · ' + 40 * Math.min(dayOfMonth, 16) + ' chats'));
          await selectRange('Week');
          await expect(preview).toHaveAttribute('alt', /23,792,608 Token · 280 chats/);
          await page.screenshot({path: testInfo.outputPath('usage-share.png')});
          await share.locator('.posterMore').click();
          await share.getByRole('button', {name:'Export CSV'}).click();
          const lastExport = () => page.evaluate(() => {
            const event = (window as PackagedWindow).__packagedBridgeEvents.filter(s => s.startsWith('usage_export:')).at(-1)!;
            return JSON.parse(event.slice('usage_export:'.length));
          });
          const csv = await lastExport();
          expect(csv.csv).not.toContain('private-project');
          expect(csv.csv.split('\r\n')).toHaveLength(7);
          await page.evaluate(id => window.onUsageExport?.(id, null), csv.id);
          const warm = await preview.getAttribute('src');
          const box = (await preview.boundingBox())!;
          await page.mouse.move(box.x + box.width * .75, box.y + 75);
          await page.mouse.down();
          await page.mouse.move(box.x + box.width * .25, box.y + 75, {steps: 4});
          await page.mouse.up();
          await expect(share.getByRole('button', {name: 'Light', exact: true})).toHaveAttribute('aria-pressed', 'true');
          await expect(share.locator('.posterViewer')).toBeHidden();
          await click('Dark');
          await selectRange('Total');
          await expect(preview).toHaveAttribute('alt', /89,938,432 Token · 640 chats/);
          await expect(share.getByRole('button', {name:'Dark'})).toHaveAttribute('aria-pressed', 'true');
          await expect.poll(() => preview.getAttribute('src')).not.toBe(warm);
          await preview.click();
          await expect(share.locator('.posterViewer')).toBeVisible();
          await page.keyboard.press('Escape');
          await expect(share.locator('.posterViewer')).toBeHidden();
          await expect(share).toBeVisible();
          for (const action of ['copy', 'save']) {
            await click(action === 'copy' ? 'Copy image' : 'Save image');
            const out = await lastExport();
            expect(out.action).toBe(action);
            expect(Object.keys(out).sort()).toEqual(['action', 'id', 'png']);
            expect('data:image/png;base64,' + out.png === await preview.getAttribute('src')).toBe(true);
            const png = Buffer.from(out.png, 'base64');
            expect(png.readUInt32BE(16)).toBe(1260);
            expect(png.readUInt32BE(20)).toBe(1944);
            if (action === 'save') await writeFile(testInfo.outputPath('usage-export.png'), png);
            await page.evaluate(() => window.onUsageExport?.('stale-id', true));
            await expect(share.locator('.posterActions button').first()).toBeDisabled();
            await page.evaluate(id => window.onUsageExport?.(id, true), out.id);
          }
          await page.keyboard.press('Escape');
          await openShare();
          await expect(preview).toBeVisible();
          await page.evaluate(() => window.applyIdeaLanguageConfig?.({language:'zh'}));
          await expect(share.getByRole('heading')).toHaveText('分享图片');
          await page.setViewportSize({width:400,height:928});
          await selectRange('日');
          await expect(preview).toHaveAttribute('alt', /1,917,472 Token · 40 次对话/);
          await page.screenshot({path: testInfo.outputPath('usage-share-day-zh.png')});
          await page.setViewportSize({width:320,height:568});
          await expect(ranges.getByText('总计')).toBeInViewport({ratio:1});
          await expect(share.getByRole('button', {name:'复制图片'})).toBeInViewport({ratio:1});
          await page.screenshot({path: testInfo.outputPath('usage-share-zh.png')});
          await share.locator('.posterFit').click();
          await expect(share.locator('.posterScroll[data-fit=true] img')).toBeInViewport({ratio:.99});
          await share.locator('.posterViewer button').first().click();
          await expect(share.locator('.posterViewer')).toBeHidden();
          await page.setViewportSize({width:1280,height:900});
          await expect.poll(() => share.evaluate(el => {
            const preview = el.querySelector('.posterPreview')!.getBoundingClientRect();
            const controls = el.querySelector('.posterControls')!.getBoundingClientRect();
            return preview.right <= controls.left + 1;
          })).toBe(true);
          await page.screenshot({path: testInfo.outputPath('usage-share-wide.png')});
          await page.evaluate(() => window.applyIdeaLanguageConfig?.({language:'en'}));
          await page.setViewportSize({width:320,height:900});
          await page.keyboard.press('Escape');
          await expect(root.locator('.topline').getByText('Total')).toHaveAttribute('aria-pressed','true');
          expect(await page.evaluate(() => localStorage.getItem('ccgui.usage.timeRange'))).toBe('{"period":"total"}');
        } else {
          await expect(root.getByRole('button', {name: 'Day', exact: true})).toHaveAttribute('aria-pressed', 'true');
          await expect(root.locator('.plot button')).toHaveCount(24);
          await expect(syncPanel).toBeHidden();
          await showSync.click();
          await expect(syncPanel).toContainText('Synced');
          await click('Custom');
          await root.getByLabel('Start date').fill('2025-02-03');
          await root.getByLabel('End date').fill('2025-02-09');
          await expect(root.locator('.date.dim')).toContainText('2025-02-03 – 2025-02-09');
          await openShare();
          await expect(ranges.getByText('Custom')).toHaveAttribute('aria-pressed','true');
          await selectRange('Day');
          await expect(preview).toHaveAttribute('alt', /1,917,472 Token · 40 chats/);
          await selectRange('Custom');
          await expect(preview).toHaveAttribute('alt', /2025-02-03 – 2025-02-09/);
          await page.keyboard.press('Escape');
          await back.click();
          await expect(page.getByRole('group', { name: 'Basic Configuration', exact: true })).toBeVisible();
          await page.setViewportSize({ width: 1280, height: 900 });
          await usageTab.click();
          await usageTab.click();
          await expect(root.getByLabel('Start date')).toHaveValue('2025-02-03');
          await expect(root.getByLabel('End date')).toHaveValue('2025-02-09');
          await page.getByRole('button', { name: 'Expand or collapse panel' }).click();
          await expect(usageTab).toBeHidden();
        }
        await expect(root.getByRole('button', { name: 'Refresh', exact: true })).toBeEnabled();
        await expect.poll(() => page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
          .filter((event) => event.startsWith('frontend_ready:')).length)).toBe(1);
        if (visit === 0) {
          await page.screenshot({ path: testInfo.outputPath('packaged-usage.png') });
          await click('Day');
          await expect(root.locator('.plot button')).toHaveCount(24);
          await click('Refresh');
          await expect(root.locator('.pct')).toHaveText('25%');
          await click('Hide sync panel');
          await expect(showSync).toBeVisible();
          expect(await page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
            .filter(s => s.startsWith('usage_stop:')).length)).toBe(1);
        }
        await back.click();
        await expect(root).toHaveCount(0);
        await expect(usageTab).toBeVisible();
        await expect(page.getByRole(visit ? 'group' : 'heading', {name: visit ? 'Basic Configuration' : 'Community', exact: true})).toBeVisible();
        await back.click();
        await expect(input).toBeVisible();
        if (!visit) {
          expect(await page.evaluate(() => (window as PackagedWindow).__packagedBridgeEvents
            .filter(s => s.startsWith('usage_stop:')).length)).toBe(2);
        }
      }
      await page.screenshot({ path: testInfo.outputPath('packaged-chat.png') });
    }
    await page.close();
  }

  expect(loadedAssets.some((name) => /^index-.*\.js\.gz$/.test(name))).toBe(true);
  expect(entryOverlappedStylesheet, 'entry fetching must start before CSS finishes').toBe(true);
  expect(loadedAssets.filter((name) => /^index-.*\.js\.gz$/.test(name)))
    .toHaveLength(cacheMode === 'enabled' ? 1 : 2);
  expect(loadedAssets.filter((name) => /^index-.*\.css$/.test(name)))
    .toHaveLength(cacheMode === 'enabled' ? 1 : 2);
  expect(loadedAssets.some((name) => /^flowDiagram-.*\.js$/.test(name))).toBe(true);
  expect(errors).toEqual([]);
  await testInfo.attach('startup-metrics', {
    body: Buffer.from(JSON.stringify({ startupMs, loadedAssets }, null, 2)),
    contentType: 'application/json',
  });
});

testPackagedTabs('enabled');
testPackagedTabs('unavailable');
testPackagedTabs('write-denied');

// A failed start must explain itself on the page: users report with a screenshot, not DevTools.
for (const failure of ['missing-entry', 'throwing-entry'] as const) {
  test(`packaged startup failure page reports diagnostics for ${failure}`, async ({ page }, testInfo) => {
    test.skip(testInfo.project.name !== 'chromium-desktop', 'JCEF resource startup is a desktop flow');
    const resources = path.resolve(process.cwd(), '../src/main/resources');
    const html = await readFile(path.join(resources, 'html/claude-chat.html'), 'utf8');
    await page.route('https://cc-gui-webview.local/assets/**', async (route) => {
      const fileName = path.posix.basename(new URL(route.request().url()).pathname);
      if (!/^index-.*\.js\.gz$/.test(fileName)) {
        await route.fulfill({ status: 200, contentType: 'text/css', body: 'body {}' });
      } else if (failure === 'missing-entry') {
        await route.fulfill({ status: 404, body: '' });
      } else {
        // Raw .gz bytes, as WebviewAssetRequestHandler serves them.
        await route.fulfill({ status: 200, body: gzipSync('throw new TypeError("fixture boom");') });
      }
    });
    await page.route('**/packaged-webview', (route) => route.fulfill({
      contentType: 'text/html',
      body: html.replace('<head>', "<head><script>window.__CCGUI_HOST_INFO__ = 'CC GUI fixture | IDE fixture';</script>"),
    }));
    await page.goto('/packaged-webview');

    const report = page.locator('pre');
    await expect(page.getByText('聊天界面加载失败 / Chat UI failed to load')).toBeVisible();
    await expect(report).toContainText(failure === 'missing-entry'
      ? /Stage: fetch\nError: Error: HTTP 404 \(https:\/\/cc-gui-webview\.local\/assets\/index-[\w-]+\.js\.gz\)/
      : /Stage: import\nError: TypeError: fixture boom/);
    await expect(report).toContainText('Host: CC GUI fixture | IDE fixture');
    await expect(report).toContainText('Browser: Mozilla/5.0');
    await expect(report).toContainText('Features: caches=yes locks=yes gzip=yes subtle=yes importmap=yes');
  });
}
