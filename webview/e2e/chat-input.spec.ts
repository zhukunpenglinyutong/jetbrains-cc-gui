import { expect, test, type Locator, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { APP_VERSION } from '../src/version/version';
import { projectCodexItemMessages } from '../../ai-bridge/services/codex/codex-item-projection.js';

type InputTestWindow = Window & typeof globalThis & {
  __sentMessages: string[];
  __bridgeMessages: string[];
  __nativePasteRequests: string[];
  __nativePasteScope: string;
  __sentAttachments: Array<Array<{ data: string }>>;
  sendToJava?: (message: string) => void;
  onCodexNativeData?: (json: string) => void;
  onCodexRuntimeEvent?: (eventJson: string) => void;
  updateSendShortcut?: (payload: string) => void;
};

async function sentMessages(page: Page) {
  return page.evaluate(() => (window as InputTestWindow).__sentMessages);
}

test('keeps a blank-line caret visible in a long draft after input', async ({ page }) => {
  const position = await page.locator('.input-editable').evaluate((editable) => {
    editable.innerHTML = '<div>draft line</div>'.repeat(30) + '<div><br></div>';
    (editable as HTMLElement).focus();
    const wrapper = editable.parentElement!;
    wrapper.scrollTop = wrapper.scrollHeight;
    const line = editable.lastElementChild!;
    const range = document.createRange();
    range.setStart(line, 0);
    range.collapse(true);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
    // This is the Chromium case that a mocked, nonempty Range rectangle misses.
    const collapsedRectCount = range.getClientRects().length;
    editable.dispatchEvent(new InputEvent('input', { inputType: 'insertParagraph', bubbles: true }));
    return {
      collapsedRectCount,
      caretBottom: line.getBoundingClientRect().bottom,
      visibleTop: wrapper.getBoundingClientRect().top,
      visibleBottom: wrapper.getBoundingClientRect().top + wrapper.clientHeight,
    };
  });

  expect(position.collapsedRectCount).toBe(0);
  expect(position.caretBottom).toBeGreaterThan(position.visibleTop);
  expect(position.caretBottom).toBeLessThanOrEqual(position.visibleBottom);
});

for (const fontSizeLevel of [1, 2, 3, 6]) {
  test(`keeps the last-line caret above the model toolbar at font level ${fontSizeLevel}`, async ({ page }) => {
    await page.evaluate((level) => localStorage.setItem('fontSizeLevel', String(level)), fontSizeLevel);
    await page.reload();
    const position = await page.locator('.input-editable').evaluate((editable) => {
      editable.innerHTML = '<div>draft line</div>'.repeat(40);
      (editable as HTMLElement).focus();
      const wrapper = editable.parentElement!;
      // Leave the last caret just below the scroll boundary to exercise our own
      // reveal logic instead of Chromium's automatic scroll on a native keypress.
      wrapper.scrollTop = wrapper.scrollHeight - wrapper.clientHeight - 12;
      const text = editable.lastChild!.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, text.length);
      range.collapse(true);
      window.getSelection()!.removeAllRanges();
      window.getSelection()!.addRange(range);
      editable.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
      const toolbar = editable.closest('.chat-input-box')!.querySelector('.button-area')!;
      return {
        caretBottom: range.getBoundingClientRect().bottom,
        toolbarTop: toolbar.getBoundingClientRect().top,
        scale: wrapper.getBoundingClientRect().height / wrapper.offsetHeight,
      };
    });

    // Keep the wrapper's 6 CSS-pixel padding between the caret and model controls;
    // allow one logical pixel for Chromium's fractional scroll rounding.
    expect((position.toolbarTop - position.caretBottom) / position.scale).toBeGreaterThanOrEqual(5);
  });
}

async function openChat(page: Page) {
  await page.addInitScript((appVersion) => {
    localStorage.setItem('lastSeenChangelogVersion', appVersion);
    localStorage.setItem('model-selection-state', JSON.stringify({
      provider: 'claude',
      claudeModel: 'claude-sonnet-4-6',
      claudePermissionMode: 'bypassPermissions',
    }));

    const bridge = window as InputTestWindow;
    bridge.__sentMessages = [];
    bridge.__bridgeMessages = [];
    bridge.__nativePasteRequests = [];
    bridge.__nativePasteScope = '';
    bridge.__sentAttachments = [];
    bridge.sendToJava = (message) => {
      if (message.startsWith('get_session_suppliers:')) {
        const request = JSON.parse(message.slice('get_session_suppliers:'.length));
        window.onSessionSuppliers?.(JSON.stringify({
          ...request, bindingToken: 'epoch-a', supplierId: 'a', activeSupplierId: 'a', suppliers: [], modelMappingEnv: {},
        }));
      }
      bridge.__bridgeMessages.push(message);
      if (message.startsWith('create_new_session:')) {
        // A provider change only commits when Java accepts the matching session transition.
        const { transitionToken } = JSON.parse(message.slice('create_new_session:'.length)) as { transitionToken: string };
        setTimeout(() => {
          window.sessionTransitionStarted?.('', '', transitionToken);
          window.clearMessages?.(undefined, transitionToken);
          window.historyLoadComplete?.(0, transitionToken);
        }, 0);
      }
      if (message.startsWith('send_message:')) {
        const payload = JSON.parse(message.slice('send_message:'.length)) as { text: string };
        bridge.__sentMessages.push(payload.text);
      }
      if (message.startsWith('paste_image:')) {
        bridge.__nativePasteRequests.push(message.slice('paste_image:'.length));
      }
      if (message.startsWith('paste_image_scope:')) {
        bridge.__nativePasteScope = message.slice('paste_image_scope:'.length);
      }
      if (message.startsWith('send_message_with_attachments:')) {
        const payload = JSON.parse(message.slice('send_message_with_attachments:'.length)) as {
          text: string; attachments: Array<{ data: string }>;
        };
        bridge.__sentMessages.push(payload.text);
        bridge.__sentAttachments.push(payload.attachments);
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
      if (message.startsWith('refresh_slash_commands:')) {
        setTimeout(() => {
          bridge.updateSlashCommands?.(JSON.stringify([
            { name: '/compact', description: 'Summarize conversation to free tokens', source: 'builtin' },
            { name: '/diff', description: 'Show pending changes diff including untracked files', source: 'builtin' },
            { name: '/init', description: 'Generate an AGENTS.md scaffold', source: 'builtin' },
            { name: '/plan', description: 'Switch to plan mode', source: 'builtin' },
            { name: '/review', description: 'Review working tree changes', source: 'builtin' },
          ]));
        }, 0);
      }
      if (message.startsWith('codex_native_list_skills:')) {
        const request = JSON.parse(message.slice('codex_native_list_skills:'.length)) as { requestId: string };
        setTimeout(() => {
          bridge.onCodexNativeData?.(JSON.stringify({
            requestType: 'codex_native_list_skills',
            requestId: request.requestId,
            source: 'native',
            data: [],
            nextCursor: null,
          }));
        }, 0);
      }
      if (message.startsWith('codex_native_list_threads:')) {
        setTimeout(() => {
          bridge.onCodexNativeData?.(JSON.stringify({
            requestType: 'codex_native_list_threads',
            source: 'native',
            data: [{
              id: 'native-thread-e2e',
              title: 'Native history fixture',
              model: 'gpt-5.5',
              messageCount: 3,
              updatedAt: '2026-10-01T00:00:00.000Z',
            }],
            total: 1,
            nextCursor: null,
          }));
        }, 0);
      }
    };
  }, APP_VERSION);
  const errorBaselineHtml = process.env.CODEX_ERROR_E2E_BASELINE_HTML;
  if (errorBaselineHtml) {
    // Exercise the previously packaged page without replacing shared production sources.
    await page.route('**/review11-error-baseline', route => route.fulfill({
      contentType: 'text/html', body: readFileSync(errorBaselineHtml, 'utf8'),
    }));
  }
  await page.goto(errorBaselineHtml ? '/review11-error-baseline' : '/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(page.locator('.sdk-warning-bar')).toHaveCount(0);
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
}

test.beforeEach(async ({ page }) => openChat(page));

test('head styles and scripts cannot push the chat input out of view', async ({ page }) => {
  await page.addStyleTag({ content: 'head, head > style, head > script { display: block !important; }' });

  await expect(page.locator('head')).toHaveCSS('display', 'none');
  await expect(page.locator('.input-editable')).toBeInViewport();
});

// A block can contain several bidi paragraphs. Its computed direction alone
// cannot tell us where Chromium placed the text or its final punctuation.
async function expectRtlLine(container: Locator, line: string) {
  await expect(container).toContainText(line);
  const layout = await container.evaluate((element, text) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const start = node.textContent!.indexOf(text);
      if (start < 0) continue;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + 1);
      const first = range.getBoundingClientRect();
      range.setStart(node, start + text.length - 1);
      range.setEnd(node, start + text.length);
      const last = range.getBoundingClientRect();
      const box = element.getBoundingClientRect();
      return {
        startsOnRight: first.right > box.left + box.width / 2,
        punctuationOnLeft: last.right <= first.left,
      };
    }
  }, line);
  expect(layout).toEqual({ startsOnRight: true, punctuationOnLeft: true });
}

test('RTL lines keep their punctuation in a mixed draft and sent message', async ({ page }) => {
  const editable = page.locator('.input-editable');
  const first = 'Please check the following error.';
  const second = 'لطفاً بررسی کنید.';
  await editable.fill(first);
  await editable.press('Shift+Enter');
  await page.keyboard.insertText(second);
  await expectRtlLine(editable, second);
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([first + '\n' + second]);
  await expectRtlLine(page.locator('.message.user .plain-text-content'), second);
});

test('a leading file reference stays LTR without changing RTL prose', async ({ page }) => {
  const editable = page.locator('.input-editable');
  const line = 'را بررسی کنید.';
  const message = '@/src/app.ts#L42 ' + line + '\nPlease check the following error in the server logs.';
  await editable.fill(message);
  await expect(editable.locator('.file-tag')).toHaveCSS('direction', 'ltr');
  await expectRtlLine(editable, line);
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([message]);
  const bubble = page.locator('.message.user .plain-text-content');
  await expect(bubble.locator('a.file-link')).toHaveAttribute('href', '/src/app.ts:42');
  await expectRtlLine(bubble, line);
});

test('RTL text follows each Markdown paragraph, list item and table cell', async ({ page }) => {
  const line = 'این خطا در نسخه 2.0 رفع شد.';
  const content = [
    '## Result\n' + line,
    '## Result\n\n' + line,
    'Status  \nשלום עולם!',
    '/src/app.ts را بررسی کنید.',
    'Status:\n- تحقق من النتيجة!\n- Run tests',
    '| Name | Value |\n| --- | --- |\n| Error | خطا رخ داد. |',
    '```js\nconst x = 1;\n```\n`npm install` را اجرا کنید.',
  ].join('\n\n');
  await page.evaluate(text => window.updateMessages!(JSON.stringify([
    { type: 'assistant', content: text, raw: { message: { content: [{ type: 'text', text }] } } },
  ])), content);

  const reply = page.locator('.message.assistant .markdown-content');
  const paragraphs = reply.locator('p').filter({ hasText: line });
  await expectRtlLine(paragraphs.nth(0), line);
  await expectRtlLine(paragraphs.nth(1), line);
  await expect(reply.locator('h2').first()).toHaveCSS('direction', 'ltr');
  await expectRtlLine(reply.locator('p').filter({ has: page.locator('br') }), 'שלום עולם!');
  await expectRtlLine(reply.locator('p').filter({ has: page.locator('a.file-link') }), 'را بررسی کنید.');
  await expect(reply.locator('li').first()).toHaveCSS('direction', 'rtl');
  await expect(reply.locator('li').last()).toHaveCSS('direction', 'ltr');
  await expectRtlLine(reply.locator('td').last(), 'خطا رخ داد.');
  await expect(reply.locator('pre')).toHaveCSS('direction', 'ltr');
  await expect(reply.locator('p code')).toHaveCSS('direction', 'ltr');
  await expectRtlLine(reply.locator('p').last(), 'را اجرا کنید.');
});

test('keeps reordered history isolated in two windows sharing a session id', async ({ page, context }) => {
  const second = await context.newPage();
  await openChat(second);
  const restore = async (target: Page, text: string) => {
    await target.evaluate(content => {
      const token = 'backend:restore';
      window.sessionTransitionStarted!('shared-id', '', token);
      window.updateMessages!(JSON.stringify([{ type: 'user', content }]), 12);
      window.updateMessages!(JSON.stringify([{ type: 'user', content: 'old preview' }]), '11');
      window.historyLoadComplete!(1, token);
      window.clearMessages!(10, token);
    }, text);
    await expect(target.locator('.message.user .message-content')).toHaveText([text]);
  };
  await restore(page, 'first history');
  await restore(second, 'second history');
  await page.evaluate(() => {
    const token = 'backend:next';
    window.sessionTransitionStarted!('next-id', '', token);
    window.clearMessages!(20, token);
    window.updateMessages!(JSON.stringify([{ type: 'user', content: 'new history' }]), 21);
    window.historyLoadComplete!(1, token);
    window.updateMessages!(JSON.stringify([{ type: 'user', content: 'late old history' }]), 13);
    window.clearMessages!(10);
  });
  await expect(page.locator('.message.user .message-content')).toHaveText(['new history']);
  await expect(second.locator('.message.user .message-content')).toHaveText(['second history']);
});

async function expectCommandBatch(page: Page, count: number) {
  const header = page.locator('.activity-summary').filter({ hasText: count + ' commands' });
  await expect(header).toBeVisible();
  await expect(header).toHaveAttribute('aria-expanded', 'true');
}

async function switchToCodex(page: Page) {
  const providerButton = page.locator('.button-area-left .selector-button').nth(1);
  await providerButton.click();
  await page.locator('[data-provider-id="codex"]').click();
  await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', 'codex');
}

test('switching CLI on the welcome screen keeps the editable draft and file references', async ({ page }) => {
  const editable = page.locator('.input-editable');
  await page.evaluate(() => window.insertFileReferencesAtCursor!(['/private/old.ts']));
  await editable.locator('.file-tag-close').click();
  const prompt = '请检查 @/src/app.ts#L42 的实现';
  await editable.fill(prompt);
  await expect(editable.locator('.file-tag')).toHaveCount(1);
  await page.locator('.messages-container [role="button"]:has(svg)').click();
  await page.locator('.provider-dropdown .selector-option').filter({ hasText: 'Codex' }).click();
  await expect(page.locator('.button-area')).toHaveAttribute('data-provider', 'codex');
  await expect(editable.locator('.file-tag')).toHaveCount(1);
  expect(await sentMessages(page)).toEqual([]);

  await editable.press('End');
  await page.keyboard.insertText(' 和 @old.ts ');
  await page.evaluate(() => window.insertFileReferencesAtCursor!(['/src/next.ts']));
  await expect(editable.locator('.file-tag')).toHaveCount(2);
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([prompt + ' 和 @old.ts @/src/next.ts']);
});

async function requestScreenshot(page: Page) {
  const requestId = await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('java-request-paste-image'));
    return (window as InputTestWindow).__nativePasteRequests.at(-1);
  });
  expect(requestId).toBeTruthy();
  return requestId!;
}

async function deliverScreenshot(page: Page, requestId: string) {
  await page.evaluate(requestId => {
    const base64 = document.createElement('canvas').toDataURL().split(',')[1];
    window.dispatchEvent(new CustomEvent('java-paste-image', { detail: { requestId, mediaType: 'image/png', base64 } }));
  }, requestId);
  await expect(page.locator('.chat-input-box .attachment-item')).toHaveCount(1);
}

test('switching CLI in a conversation keeps a multiline draft and its screenshot until submit', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId!('existing-claude-session');
    window.updateMessages!(JSON.stringify([{ type: 'user', content: 'previous turn' }]));
  });
  await expect(page.locator('.message.user')).toHaveCount(1);
  const editable = page.locator('.input-editable');
  const prompt = '检查这张截图\n保留这一行';
  await editable.fill(prompt);
  await deliverScreenshot(page, await requestScreenshot(page));
  const screenshot = page.locator('.chat-input-box .attachment-item');
  await switchToCodex(page);
  await expect(page.locator('.message.user')).toHaveCount(0);
  await expect(editable).toHaveText(prompt, { useInnerText: true });
  await expect(screenshot).toHaveCount(1);
  expect(await sentMessages(page)).toEqual([]);

  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([prompt]);
  expect(await page.evaluate(() => (window as InputTestWindow).__sentAttachments[0])).toHaveLength(1);
  await expect(editable).toBeEmpty();
  await expect(screenshot).toHaveCount(0);
});

test('a pending screenshot follows a CLI switch but stays out of a subsequently opened history', async ({ page }) => {
  await page.evaluate(() => window.setSessionId!('old-session'));
  const requestId = await requestScreenshot(page);
  await switchToCodex(page);
  await deliverScreenshot(page, requestId);
  await page.evaluate(() => {
    const token = 'backend:open-history';
    window.sessionTransitionStarted!('other-session', '', token);
    window.clearMessages!(undefined, token);
    window.historyLoadComplete!(1, token);
  });
  await expect(page.locator('.chat-input-box .attachment-item')).toHaveCount(0);
  expect(await sentMessages(page)).toEqual([]);
});

async function showCodexUpdate(page: Page) {
  await switchToCodex(page);
  const editable = page.locator('.input-editable');
  await editable.fill('unfinished question');
  const query = () => page.evaluate(() =>
    (window as InputTestWindow).__bridgeMessages.find(m => m.startsWith('check_cli_update:')));
  await expect.poll(query).toBeTruthy();
  const request = JSON.parse((await query())!.slice('check_cli_update:'.length));
  expect(request).toMatchObject({ id: 'codex', manual: false });
  await page.evaluate(payload => window.onCliUpdateCheck?.(JSON.stringify({
    ...payload,
    result: { currentVersion: '0.177.1', latestVersion: '0.177.4', updateAvailable: true, homebrew: true },
  })), request);
  const notice = page.getByRole('complementary', { name: 'CLI update available' });
  await expect(notice).toContainText('0.177.1 → 0.177.4');
  await expect(editable).toBeFocused();
  await expect(page.locator('.messages-container')).not.toContainText('0.177.4');
  const installs = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('install_cli_update:')));
  return { notice, editable, installs };
}

test('Codex update notice preserves the draft and stays out of the transcript', async ({ page }) => {
  const { notice, editable } = await showCodexUpdate(page);
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await notice.evaluate(el => {
    const composer = el.nextElementSibling!;
    const { bottom, left, right } = el.getBoundingClientRect();
    const box = composer.getBoundingClientRect();
    return composer.classList.contains('chat-input-box') && el.scrollWidth <= el.clientWidth
      && Math.abs(left - box.left) < 1 && Math.abs(right - box.right) < 1 && bottom >= box.top;
  })).toBe(true);
  await notice.getByRole('button', { name: 'More update options' }).click();
  await notice.getByRole('button', { name: 'Update details', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('brew upgrade --cask codex');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await notice.getByRole('button', { name: 'Remind me in 24 hours' }).click();
  await expect(notice).toHaveCount(0);
  await expect(editable).toHaveText('unfinished question');
  expect(await sentMessages(page)).toEqual([]);
});

test('Codex update notice waits for the reply and verifies the update without sending the draft', async ({ page }, testInfo) => {
  const { notice, editable, installs } = await showCodexUpdate(page);
  await page.evaluate(() => window.showLoading?.('true'));
  await notice.getByRole('button', { name: 'Update after reply' }).click();
  await expect(notice).toContainText('Update queued');
  expect(await installs()).toEqual([]);
  await page.evaluate(() => window.showLoading?.('false'));
  await expect.poll(installs).toHaveLength(1);
  const payload = JSON.parse((await installs())[0].slice('install_cli_update:'.length));
  await expect(notice).toContainText('Checking Codex CLI');
  await page.evaluate(request => window.onCliUpdateInstall?.(JSON.stringify({ ...request, status: 'installing' })), payload);
  const trigger = notice.getByRole('button', { name: /Installing Codex CLI/ });
  await expect(trigger).toBeVisible();
  await expect(notice.getByRole('progressbar')).toBeVisible();
  await expect(notice.getByRole('progressbar')).not.toHaveAttribute('aria-valuenow');
  const inputTop = (await page.locator('.chat-input-box').boundingBox())!.y;
  const height = await notice.evaluate(el => {
    const bounds = el.getBoundingClientRect();
    const zoom = bounds.height / (el as HTMLElement).offsetHeight;
    return (el.nextElementSibling!.getBoundingClientRect().top - bounds.top) / zoom;
  });
  expect(Math.abs(height - 32)).toBeLessThan(1);
  await trigger.click();
  const panel = notice.getByRole('dialog', { name: 'Update details' });
  await expect(panel).toContainText('Homebrew');
  await expect(panel.locator('[aria-current="step"]')).toContainText('Download and install');
  expect((await page.locator('.chat-input-box').boundingBox())!.y).toBe(inputTop);
  await page.screenshot({ path: testInfo.outputPath('codex-update-progress.png') });
  await page.evaluate(request => window.onCliUpdateInstall?.(JSON.stringify({ ...request, status: 'verifying' })), payload);
  await expect(notice).toContainText('Verifying new version');
  await expect(panel.locator('[aria-current="step"]')).toContainText('Verify new version');
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(notice.getByRole('button', { name: /Verifying new version/ })).toBeFocused();
  await page.evaluate(request => window.onCliUpdateInstall?.(JSON.stringify({
    ...request, status: 'updated', version: '0.177.4',
  })), payload);
  await expect(notice).toContainText('Codex CLI updated');
  await expect(editable).toHaveText('unfinished question');
  expect(await sentMessages(page)).toEqual([]);
});

test('Codex update notice keeps retry accessible on a narrow sidebar and rejects stale progress', async ({ page }) => {
  const { notice, editable, installs } = await showCodexUpdate(page);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'light'));
  await notice.getByRole('button', { name: 'Update now', exact: true }).click();
  const first = JSON.parse((await installs())[0].slice('install_cli_update:'.length));
  await page.evaluate(request => {
    window.onCliUpdateInstall?.(JSON.stringify({ ...request, status: 'installing' }));
    window.onCliUpdateInstall?.(JSON.stringify({ ...request, status: 'failed' }));
  }, first);
  await notice.getByRole('button', { name: /Codex CLI update failed/ }).click();
  const panel = notice.getByRole('dialog');
  await expect(panel).toContainText('Homebrew could not complete the update');
  await expect(panel).toBeInViewport({ ratio: 1 });
  await notice.getByRole('button', { name: 'Retry', exact: true }).click();
  await expect(panel).toHaveCount(0);
  expect(await installs()).toHaveLength(2);
  await page.evaluate(request => window.onCliUpdateInstall?.(JSON.stringify({ ...request, status: 'verifying' })), first);
  await expect(notice.getByRole('progressbar')).toHaveAccessibleName('Checking Codex CLI');
  await expect(editable).toHaveText('unfinished question');
  expect(await sentMessages(page)).toEqual([]);
});

async function emitCodexRuntimeEvent(page: Page, event: Record<string, unknown>) {
  await page.evaluate((payload) => {
    (window as InputTestWindow).onCodexRuntimeEvent?.(JSON.stringify(payload));
  }, event);
}

async function submitCodexCompact(page: Page) {
  const editable = page.locator('.input-editable');
  await editable.fill('/compact');
  // Escape can only dismiss the menu after debounced completion detection opens it.
  await expect(page.locator('.completion-dropdown .dropdown-item-label').filter({ hasText: /^\/compact$/ })).toBeVisible();
  await editable.press('Escape');
  await expect(page.locator('.completion-dropdown')).toHaveCount(0);
  await editable.press('Enter');
}

test('opening a chat never auto-opens release notes and the version tag still opens them', async ({ page }, testInfo) => {
  await page.addInitScript(() => localStorage.setItem('lastSeenChangelogVersion', '0.0.1'));
  await page.reload();
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(page.locator('.changelog-overlay')).toHaveCount(0);
  await page.locator('.version-tag').click();
  await expect(page.locator('.changelog-dialog')).toBeVisible();
  await page.locator('.changelog-close-btn').click();
  await expect(page.locator('.changelog-overlay')).toHaveCount(0);
  await page.reload();
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(page.locator('.changelog-overlay')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('chat-without-release-notes.png') });
});

test('release notes recover from a failed history read and append the translation on scroll', async ({ page }) => {
  await page.route('**/assets/changelog-history-*.json', route => route.abort(), { times: 1 });
  await page.locator('.version-tag').click();
  await page.keyboard.press('ArrowRight');
  await page.locator('.changelog-body[role="alert"] button').click();
  const body = page.locator('.changelog-body');
  await expect(body.locator('.changelog-content').first()).toBeVisible();
  await expect.poll(() => body.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.querySelectorAll('.changelog-divider').length;
  }), { intervals: [50] }).toBe(1);
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.changelog-page-text')).toHaveText(/^1 \//);
  expect(await body.evaluate(el => el.scrollTop)).toBe(0);
});

test('Claude replaces the optimistic send in place before the first reply', async ({ page }) => {
  const input = page.locator('.input-editable');
  await input.fill('check @terminal://build');
  await page.getByRole('button', { name: 'Send message (Enter)' }).click();
  await expect.poll(() => sentMessages(page)).toEqual(['check @terminal://build']);
  const bubble = page.locator('.message.user');
  const anchor = await bubble.getAttribute('data-message-anchor-id');
  expect(anchor).toBeTruthy();
  await page.evaluate(() => {
    const send = (window as InputTestWindow).__bridgeMessages.find(message => message.startsWith('send_message:'))!;
    const { clientMessageId } = JSON.parse(send.slice('send_message:'.length));
    window.updateMessages?.(JSON.stringify([{
      type: 'user', content: 'check Terminal Output (build)', timestamp: '2026-01-01T00:00:00Z', raw: { clientMessageId },
    }]));
  });
  await expect(bubble.locator('.message-content')).toHaveText(['check Terminal Output (build)']);
  await expect(bubble).toHaveAttribute('data-message-anchor-id', anchor!);
  await page.evaluate(() => window.setSessionId?.('first-session'));
  await expect(bubble).toHaveAttribute('data-message-anchor-id', anchor!);
});

test('Enter sends once and a held key cannot submit the next draft', async ({ page }) => {
  const editable = page.locator('.input-editable');
  await editable.fill('first message');
  await page.keyboard.down('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['first message']);
  await expect(editable).toBeEmpty();

  await page.keyboard.insertText('next draft');
  await page.keyboard.down('Enter');
  await expect(editable).toHaveText('next draft');
  await page.keyboard.up('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['first message']);
});

test('Markdown review-only drafts preserve original context through the chat send bridge', async ({ page }) => {
  await page.evaluate(() => {
    window.setArtifactReviewTarget?.(JSON.stringify({ targetId: 'tab', targetEpoch: 'epoch' }));
    window.addArtifactReview?.(JSON.stringify({
      id: 'e2e-review', kind: 'review', targetId: 'tab', targetEpoch: 'epoch', path: 'docs/中文 plan.md', documentHash: 'snapshot-hash',
      annotations: [{ id: 'comment', revision: 1, selectedText: '/clear 原文', sourceText: '**原文**',
        comment: '请修改这一段', startLine: 3, endLine: 4, status: 'attached', precision: 'block' }],
    }));
  });
  await expect(page.locator('.artifact-review-drafts summary')).toContainText('1');
  await page.locator('.artifact-review-drafts summary').click();
  await expect(page.locator('.artifact-review-drafts')).toContainText('请修改这一段');
  await expect(page.locator('.artifact-review-reference')).toContainText('中文 plan.md 3:4');
  await expect(page.locator('.artifact-review-reference')).not.toContainText('已定位');
  expect(await page.locator('.artifact-review-reference').evaluate(element => {
    const article = element.closest('article')!.getBoundingClientRect();
    const label = element.querySelector('small')!.getBoundingClientRect();
    return label.right > article.left + article.width / 2;
  })).toBe(true);
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toHaveLength(1);
  const [text] = await sentMessages(page);
  expect(text).toContain('docs/中文 plan.md');
  // The durable envelope carries display context only; sourceText and documentHash
  // are internal anchor/snapshot fields (see markdownReviewMessage tests).
  expect(text).not.toContain('snapshot-hash');
  expect(text).toContain('/clear 原文');
  expect(text).not.toContain('**原文**');
  expect(text).toContain('请修改这一段');
  expect(text).not.toContain('handling instructions');
  await expect(page.locator('.markdown-review-context')).toHaveCount(1);
  await expect(page.locator('.markdown-review-context')).not.toHaveAttribute('open');
  await page.locator('.markdown-review-context > summary').click();
  await expect(page.locator('.markdown-review-context')).toContainText('请修改这一段');
  await expect(page.locator('.artifact-review-drafts')).toHaveCount(0);
});

test('an automatically added review opens its draft details without sending a message', async ({ page }) => {
  await page.evaluate(() => {
    window.setArtifactReviewTarget?.(JSON.stringify({ targetId: 'tab', targetEpoch: 'epoch' }));
    window.addArtifactReview?.(JSON.stringify({
      id: 'automatic-review', automatic: true, kind: 'review', targetId: 'tab', targetEpoch: 'epoch',
      path: 'docs/柜机数据WSS接口文档.md', documentHash: 'snapshot-hash',
      annotations: [{ id: 'comment', revision: 1, selectedText: 'boardId 相同', sourceText: 'boardId 相同',
        comment: '测试', startLine: 30, endLine: 30, status: 'attached', precision: 'source' }],
    }));
  });
  await expect(page.locator('.artifact-review-drafts')).toHaveAttribute('open');
  await expect(page.locator('.artifact-review-reference')).toContainText('柜机数据WSS接口文… 30:30');
  expect(await sentMessages(page)).toHaveLength(0);
  await page.locator('.artifact-review-drafts summary').click();
  await expect(page.locator('.artifact-review-drafts')).not.toHaveAttribute('open');
});

test('reviews arriving while Settings is open switch back to chat and recover once the input mounts', async ({ page }) => {
  await page.evaluate(() => document.querySelector('.header .codicon-settings-gear')?.closest('button')?.click());
  await expect(page.locator('.input-editable')).toHaveCount(0);
  await page.evaluate(() => {
    const bridge = window as InputTestWindow;
    const original = bridge.sendToJava!;
    bridge.sendToJava = message => {
      original(message);
      if (message.startsWith('artifact_review_ready')) setTimeout(() => {
        window.setArtifactReviewTarget?.(JSON.stringify({ targetId: 'tab', targetEpoch: 'epoch' }));
        window.addArtifactReview?.(JSON.stringify({
          id: 'from-settings', automatic: true, targetId: 'tab', targetEpoch: 'epoch', path: 'plan.md', documentHash: 'hash',
          annotations: [{ id: 'comment', revision: 1, selectedText: 'source', sourceText: 'source',
            comment: 'created while settings was open', startLine: 1, endLine: 1, status: 'attached', precision: 'source' }],
        }));
      }, 0);
    };
    window.showArtifactReviewChat?.();
  });
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(page.locator('.artifact-review-drafts')).toHaveAttribute('open');
  await expect(page.locator('.artifact-review-drafts article')).toHaveCount(1);
  await expect(page.locator('.artifact-review-drafts')).toContainText('created while settings was open');
  expect(await sentMessages(page)).toHaveLength(0);
});

test('Shift+Enter preserves a multiline message before Enter sends it', async ({ page }) => {
  const editable = page.locator('.input-editable');
  await editable.fill('first line');
  await editable.press('Shift+Enter');
  await page.keyboard.insertText('second line');
  await expect(editable).toHaveText('first line\nsecond line', { useInnerText: true });
  await editable.press('Enter');

  await expect.poll(() => sentMessages(page)).toEqual(['first line\nsecond line']);
  await expect(editable).toBeEmpty();
});

test('Cmd/Ctrl+Enter mode lets plain Enter insert a paragraph and uses the new shortcut', async ({ page }) => {
  await page.evaluate(() => {
    (window as InputTestWindow).updateSendShortcut?.(JSON.stringify({ sendShortcut: 'cmdEnter' }));
  });
  const editable = page.locator('.input-editable');
  await expect(editable).toHaveAttribute('data-placeholder', /⌘Enter/);
  await editable.fill('first line');
  await editable.press('Enter');
  await page.keyboard.insertText('second line');
  expect(await sentMessages(page)).toEqual([]);
  await editable.press('Control+Enter');

  await expect.poll(() => sentMessages(page)).toEqual(['first line\nsecond line']);
  await expect(editable).toBeEmpty();
});

async function startEnhancement(page: Page, fromToolbar = false) {
  const editor = page.locator('.input-editable');
  await editor.fill('original draft');
  if (fromToolbar) await page.locator('.enhance-prompt-button').click();
  else await editor.press('Meta+/');
  await expect(page.locator('.prompt-enhancer-dialog')).toBeVisible();
  return page.evaluate(() => {
    const message = (window as InputTestWindow).__bridgeMessages.find(m => m.startsWith('enhance_prompt:'))!;
    return JSON.parse(message.slice('enhance_prompt:'.length)).requestId as string;
  });
}

test('a toolbar enhancement owns Enter only through its matching keyup', async ({ page }) => {
  const requestId = await startEnhancement(page, true);
  await page.evaluate(id => window.updateEnhancedPrompt?.(JSON.stringify({
    requestId: id, done: true, success: true, enhancedPrompt: 'updated draft',
  })), requestId);
  await expect(page.locator('.prompt-enhancer-btn.primary')).toBeEnabled();
  await page.keyboard.down('Enter');
  await expect(page.locator('.input-editable')).toHaveText('updated draft');
  await page.evaluate(() => window.execContextAction?.('send'));
  expect(await sentMessages(page)).toEqual([]);
  await page.keyboard.up('Enter');
  await page.locator('.input-editable').focus();
  await page.evaluate(() => window.execContextAction?.('send'));
  await expect.poll(() => sentMessages(page)).toEqual(['updated draft']);
});

test('prompt enhancement leaves Enter and Escape to conversation search', async ({ page }) => {
  const requestId = await startEnhancement(page);
  await page.evaluate(id => window.updateEnhancedPrompt?.(JSON.stringify({
    requestId: id, done: true, success: true, enhancedPrompt: 'partial result', error: 'Length limit',
  })), requestId);
  await expect(page.locator('.prompt-enhancer-partial-warning')).toBeVisible();
  const isMac = await page.evaluate(() => {
    const ua = navigator as Navigator & { userAgentData?: { platform?: string } };
    return /mac|iphone|ipad|ipod/i.test(ua.userAgentData?.platform ?? navigator.userAgent);
  });
  await page.keyboard.press(isMac ? 'Meta+f' : 'Control+f');
  const search = page.locator('.cc-search-input');
  await expect(search).toBeFocused();
  await search.press('Enter');
  await search.press('Escape');
  await expect(search).toBeHidden();
  await expect(page.locator('.prompt-enhancer-dialog')).toBeVisible();
  await expect(page.locator('.input-editable')).toHaveText('original draft');
  expect(await sentMessages(page)).toEqual([]);
});

test('a hidden prompt enhancer leaves keyboard input to questions and approvals', async ({ page }) => {
  await page.evaluate(() => window.showLoading?.('true'));
  await startEnhancement(page);
  await page.evaluate(() => window.showAskUserQuestionDialog?.(JSON.stringify({
    requestId: 'question', toolName: 'AskUserQuestion', dialogToken: 'question-token',
    questions: [{ question: 'What should change?', multiSelect: false, options: [] }],
  })));
  const answer = page.locator('.ask-user-question-dialog textarea');
  await answer.fill('line one');
  await answer.press('Enter');
  await expect(answer).toHaveValue('line one\n');
  await page.evaluate(() => window.showPermissionDialog?.(JSON.stringify({
    channelId: 'approval', toolName: 'Bash', dialogToken: 'approval-token', inputs: { command: 'ls' },
  })));
  await page.locator('.ask-user-question-dialog .action-button.primary').click();
  const option = page.locator('.permission-dialog-v3-option').first();
  await option.focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(m => m.startsWith('permission_decision:')).length)).toBe(1);
  await expect(page.locator('.prompt-enhancer-dialog')).toBeVisible();
  expect(await sentMessages(page)).toEqual([]);
});

test('a late enhancement cannot replace the draft after a session switch', async ({ page }) => {
  await page.evaluate(() => window.setSessionId!('session-a'));
  const requestId = await startEnhancement(page);
  await page.evaluate(id => {
    const token = 'backend:open-other-history';
    window.sessionTransitionStarted!('session-b', '', token);
    window.clearMessages!(undefined, token);
    window.setSessionId!('session-b', token);
    window.historyLoadComplete!(1, token);
    window.updateEnhancedPrompt?.(JSON.stringify({
      requestId: id, done: true, success: true, enhancedPrompt: 'from A',
    }));
  }, requestId);
  await expect(page.locator('.prompt-enhancer-dialog')).toBeHidden();
  await expect(page.locator('.input-editable')).not.toHaveText('from A');
});

test('IME confirmation keeps an unfinished composition separate from sending', async ({ page, context }) => {
  const editable = page.locator('.input-editable');
  await editable.click();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.imeSetComposition', { text: '中', selectionStart: 1, selectionEnd: 1 });
  await page.keyboard.press('Enter');
  // Let the post-composition guard expire while Chromium still owns the composition.
  await page.waitForTimeout(250);
  await page.keyboard.press('Enter');
  await expect(editable).toHaveText('中');
  expect(await sentMessages(page)).toEqual([]);

  await cdp.send('Input.imeSetComposition', { text: '中文', selectionStart: 2, selectionEnd: 2 });
  await page.waitForTimeout(250);
  await page.keyboard.press('Enter');
  await expect(editable).toHaveText('中文');
  expect(await sentMessages(page)).toEqual([]);

  await cdp.send('Input.insertText', { text: '中文' });
  await page.waitForTimeout(250);
  await page.keyboard.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['中文']);
  await expect(editable).toBeEmpty();
});

test('leaving the chat before debounce preserves the latest draft', async ({ page }) => {
  await page.locator('.input-editable').evaluate((editable) => {
    editable.textContent = 'draft saved while leaving';
    editable.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
    const settingsButton = document.querySelector('.header .codicon-settings-gear')?.closest('button');
    settingsButton?.click();
  });
  await expect(page.locator('.input-editable')).toHaveCount(0);
  await page.locator('button:has(.codicon-arrow-left)').click();

  await expect(page.locator('.input-editable')).toHaveText('draft saved while leaving');
  expect(await sentMessages(page)).toEqual([]);
});

test('client drafts survive offline edits, reload, and a replacement page without leaking across tabs', async ({ page, context }, testInfo) => {
  await page.addInitScript(() => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = new URL(location.href).searchParams.get('draftWindow') ?? 'draft-a';
  });
  await page.goto('/?draftWindow=draft-a');
  const input = page.locator('.input-editable');
  await expect(input).toBeVisible();
  await input.fill('中文草稿 and English');
  await context.setOffline(true);
  await input.press('End');
  await page.keyboard.insertText(' 离线编辑');
  await expect.poll(() => page.evaluate(async () => {
    const cache = await caches.open('ccgui-drafts-v1');
    const response = await cache.match('https://cc-gui-webview.local/drafts/draft-a');
    return response ? (await response.json()).text : '';
  })).toBe('中文草稿 and English 离线编辑');
  await context.setOffline(false);
  await page.reload();
  await expect(input).toHaveText('中文草稿 and English 离线编辑');
  await page.screenshot({ path: testInfo.outputPath('client-draft-restored.png') });

  await page.goto('/?draftWindow=draft-b');
  await expect(input).toBeEmpty();
  await input.fill('independent tab');
  await page.goto('/?draftWindow=draft-a');
  await expect(input).toHaveText('中文草稿 and English 离线编辑');

  // A newly created browser document still resolves the Java window's stable draft key.
  const replacement = await context.newPage();
  await replacement.addInitScript(() => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'draft-a';
    window.sendToJava = () => {};
  });
  await replacement.goto('/?draftWindow=draft-a');
  await expect(replacement.locator('.input-editable')).toHaveText('中文草稿 and English 离线编辑');
  await replacement.close();

  await input.fill('');
  await expect.poll(() => page.evaluate(async () => Boolean(await (await caches.open('ccgui-drafts-v1'))
    .match('https://cc-gui-webview.local/drafts/draft-a')))).toBe(false);
  await page.reload();
  await expect(input).toBeEmpty();
});

test('a restarted workspace restores only the original tab draft after another project opens', async ({ page, context }) => {
  const original = 'host:tab:project:84ba079e-a4ce-4291-88bf-3b161d2b46c7';
  const sibling = 'host:tab:project:de05510b-3435-40d0-9bac-5257f9586347';
  const other = 'host:tab:other:1b346add-e8c9-4716-b95b-fd8f87cd54cc';
  const draft = '未发送的提示词 💬';
  const cached = (target: Page, key: string) => target.evaluate(async id => {
    const cache = await caches.open('ccgui-drafts-v1');
    const row = await cache.match('https://cc-gui-webview.local/drafts/' + encodeURIComponent(id));
    return row ? (await row.json()).text : null;
  }, key);
  const reopen = async (key: string) => {
    // A fresh top-level page has no sessionStorage or recovery ticket from the old IDE.
    const target = await context.newPage();
    await target.addInitScript(id => { window.__CCGUI_DRAFT_CACHE_KEY__ = id; }, key);
    await openChat(target);
    // Two tabs can show the same history while their editors remain independent.
    if (key !== other) {
      await target.evaluate(() => {
        window.setSessionId!('shared-history');
        window.updateMessages!(JSON.stringify([{ type: 'user', content: 'previous turn' }]));
      });
      await expect(target.locator('.message.user')).toContainText('previous turn');
    }
    return target;
  };
  await page.addInitScript(id => { window.__CCGUI_DRAFT_CACHE_KEY__ = id; }, original);
  await page.reload();
  await page.locator('.input-editable').fill(draft);
  await expect.poll(() => cached(page, original)).toBe(draft);
  await page.close();

  const first = await reopen(other);
  await expect(first.locator('.input-editable')).toBeEmpty();
  await first.evaluate(id => window.pruneClosedDrafts!(JSON.stringify({
    scope: 'host:', open: [id], capturedAt: Date.now(),
  })), other);
  await first.locator('.input-editable').fill('discard on explicit close');
  await expect.poll(() => cached(first, other)).toBe('discard on explicit close');
  await first.close();

  const peer = await reopen(sibling);
  await expect(peer.locator('.input-editable')).toBeEmpty();
  await peer.evaluate(({ sibling, other }) => window.pruneClosedDrafts!(JSON.stringify({
    scope: 'host:', open: [sibling], closed: [other], capturedAt: Date.now(),
  })), { sibling, other });
  await expect.poll(() => cached(peer, other)).toBeNull();
  expect(await cached(peer, original)).toBe(draft);

  const peerInput = peer.locator('.input-editable');
  await peerInput.fill('temporarily edited');
  await expect.poll(() => cached(peer, sibling)).toBe('temporarily edited');
  await peerInput.fill('');
  await expect.poll(() => cached(peer, sibling)).toBeNull();
  await peer.close();

  const restored = await reopen(original);
  const input = restored.locator('.input-editable');
  await expect(input).toHaveText(draft);
  expect(await sentMessages(restored)).toEqual([]);
  await input.press('Enter');
  await expect.poll(() => sentMessages(restored)).toEqual([draft]);
  await expect.poll(() => cached(restored, original)).toBeNull();
  await restored.close();
  const afterSend = await reopen(original);
  await expect(afterSend.locator('.input-editable')).toBeEmpty();
  const afterClear = await reopen(sibling);
  await expect(afterClear.locator('.input-editable')).toBeEmpty();
});

test('frame recovery cancels while a screenshot or IME composition is pending', async ({ page }) => {
  await page.addInitScript(() => { window.__CCGUI_DRAFT_CACHE_KEY__ = 'busy-editor'; });
  await page.reload();
  const input = page.locator('.input-editable');
  await input.fill('draft');
  const prepare = () => page.evaluate(async () => {
    const token = crypto.randomUUID();
    await window.__ccguiPrepareRecoveryDraft!(token, true);
    return (window as InputTestWindow).__bridgeMessages.filter(message => message.endsWith(':' + token))
      .map(message => message.split(':')[0]);
  });

  const requestId = await requestScreenshot(page);
  expect(await prepare()).toEqual(['recovery_draft_cancelled']);
  await deliverScreenshot(page, requestId);
  expect(await prepare()).toEqual(['recovery_draft_ready']);
  await input.dispatchEvent('compositionstart');
  expect(await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('recovery_draft_')).map(message => message.split(':')[0])))
    .toEqual(['recovery_draft_cancelled', 'recovery_draft_ready', 'recovery_draft_cancelled']);
  expect(await prepare()).toEqual(['recovery_draft_cancelled']);
  await input.dispatchEvent('compositionend');

  expect(await prepare()).toEqual(['recovery_draft_ready']);
  await page.reload();
  await expect(input).toHaveText('draft');
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  expect(await sentMessages(page)).toEqual([]);
});

test('frame recovery keeps the latest draft and screenshot with the running chat', async ({ page, context }) => {
  const checkNoTaskActions = async (target: Page) => {
    expect(await target.evaluate(() => (window as InputTestWindow).__bridgeMessages
      .filter(message => /^(send_message(_with_attachments)?|interrupt_session|create_new_session):/.test(message)))).toEqual([]);
  };
  const prepare = async (text: string, reload: boolean) => {
    const token = await page.locator('.input-editable').evaluate((editable, args) => {
      const token = crypto.randomUUID();
      window.requestAnimationFrame = () => 0;
      editable.textContent = args.text;
      editable.dispatchEvent(new InputEvent('input', { inputType: 'insertText', bubbles: true }));
      // Capture before either input debounce can run, with no animation frames available.
      void window.__ccguiPrepareRecoveryDraft!(token, args.reload);
      return token;
    }, { text, reload });
    await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages))
      .toContain('recovery_draft_ready:' + token);
    await checkNoTaskActions(page);
    return token;
  };
  const replay = (target: Page) => target.evaluate(() => {
    window.setSessionId!('running-chat');
    window.updateMessages!(JSON.stringify([{ type: 'user', content: 'previous turn' }]));
    window.showLoading!('true');
  });
  await page.addInitScript(() => { window.__CCGUI_DRAFT_CACHE_KEY__ = 'tab-a'; });
  await page.reload();
  await expect(page.locator('.input-editable')).toBeVisible();
  await replay(page);
  await deliverScreenshot(page, await requestScreenshot(page));
  await prepare('unsent before reload', true);
  await page.reload();
  await expect(page.locator('.input-editable')).toHaveText('unsent before reload');
  await replay(page);
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  const token = await prepare('最新输入 before rebuild', false);
  await page.close();

  for (const key of ['tab-b', 'tab-a']) {
    const replacement = await context.newPage();
    await replacement.addInitScript(({ key, token }) => {
      window.__CCGUI_DRAFT_CACHE_KEY__ = key;
      window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = token;
    }, { key, token });
    await openChat(replacement);
    if (key === 'tab-a') {
      await replay(replacement);
      await expect(replacement.locator('.message.user')).toContainText('previous turn');
    }
    await expect(replacement.locator('.input-editable')).toHaveText(key === 'tab-a' ? '最新输入 before rebuild' : '');
    await expect(replacement.locator('.attachment-item')).toHaveCount(key === 'tab-a' ? 1 : 0);
    await checkNoTaskActions(replacement);
    await replacement.close();
  }
});

test('a slow replacement recovers images without overwriting new input', async ({ page, context }) => {
  await page.addInitScript(() => { window.__CCGUI_DRAFT_CACHE_KEY__ = 'slow-tab'; });
  await page.reload();
  const editor = page.locator('.input-editable');
  await editor.fill('original');
  await deliverScreenshot(page, await requestScreenshot(page));
  const token = await page.evaluate(async () => {
    const ticket = crypto.randomUUID();
    await window.__ccguiPrepareRecoveryDraft!(ticket, false);
    return ticket;
  });
  await page.close();
  const replacement = await context.newPage();
  await replacement.addInitScript(ticket => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'slow-tab';
    window.__CCGUI_RECOVERY_DRAFT_TOKEN__ = ticket;
    const gate = new Promise<void>(resolve => window.addEventListener('releaseRecovery', () => resolve(), { once: true }));
    const match = Cache.prototype.match;
    Cache.prototype.match = async function (request, options) {
      if (request instanceof Request && request.url.includes('?recovery=')) await gate;
      return match.call(this, request, options);
    };
  }, token);
  await openChat(replacement);
  const input = replacement.locator('.input-editable');
  await input.fill('new input');
  await replacement.evaluate(() => window.dispatchEvent(new Event('releaseRecovery')));
  const merge = replacement.locator('.draft-recovery button').first();
  await expect(merge).toBeVisible();
  await expect(input).toHaveText('new input');
  await merge.click();
  await expect(input).toHaveText('new input original', { useInnerText: true });
  await expect(replacement.locator('.attachment-item')).toHaveCount(1);
  await expect(merge).toHaveCount(0);
  await expect.poll(() => replacement.evaluate(() => (window as InputTestWindow).__bridgeMessages))
    .toContain('recovery_draft_consumed:' + token);
  await replacement.close();
});

test('denied client draft storage does not prevent typing or sending', async ({ page }) => {
  await page.addInitScript(() => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'storage-denied';
    const open = caches.open.bind(caches);
    caches.open = (name) => name === 'ccgui-drafts-v1'
      ? Promise.reject(new DOMException('Storage denied', 'SecurityError')) : open(name);
  });
  await page.reload();
  const input = page.locator('.input-editable');
  await input.fill('still editable');
  await input.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['still editable']);
  await expect(input).toBeEmpty();
});

test('a reload right after typing keeps the latest draft and a cleared draft stays cleared', async ({ page }) => {
  await page.addInitScript(() => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'fast-reload';
  });
  await page.reload();
  const input = page.locator('.input-editable');
  await input.fill('typed just before reload');
  // No wait: the debounced Cache Storage write cannot finish before the document unloads.
  await page.reload();
  await expect(input).toHaveText('typed just before reload');

  await input.fill('');
  await page.reload();
  await expect(input).toBeEmpty();
});

test('a stalled draft store does not keep the chat blank', async ({ page }) => {
  await page.addInitScript(() => {
    window.__CCGUI_DRAFT_CACHE_KEY__ = 'storage-stalled';
    const open = caches.open.bind(caches);
    caches.open = (name) => name === 'ccgui-drafts-v1' ? new Promise(() => {}) : open(name);
  });
  await page.reload();
  const input = page.locator('.input-editable');
  await input.fill('typed after the restore timeout');
  await input.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['typed after the restore timeout']);
});

test('remote tab repaint preserves input selection and IME composition without changing zoom', async ({ page }) => {
  const input = page.locator('.input-editable');
  await input.fill('中文 English');
  const initial = await input.evaluate((element) => {
    element.focus();
    const selection = getSelection()!;
    const range = document.createRange();
    range.setStart(element.firstChild!, 2);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    const app = document.getElementById('app')!;
    const snapshot = { text: element.textContent, zoom: app.style.zoom, offset: selection.anchorOffset };
    for (let count = 0; count < 5; count++) window.onTabActivated?.(true);
    return snapshot;
  });
  await expect(page.locator('#ccgui-remote-repaint')).toHaveCount(0);
  expect(await input.evaluate((element) => ({
    text: element.textContent,
    zoom: document.getElementById('app')!.style.zoom,
    offset: getSelection()!.anchorOffset,
  }))).toEqual(initial);
  await expect(input).toBeFocused();
  await input.dispatchEvent('compositionend', { data: '中文' });
  await page.keyboard.insertText('测试');
  await expect(input).toHaveText('中文测试 English');
  expect(await sentMessages(page)).toEqual([]);
});

test('a reloaded stream keeps growing from its snapshot before the next full update', async ({ page }) => {
  await page.evaluate(() => {
    window.showLoading?.('true');
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'Repeat the greeting' },
      { type: 'assistant', content: 'Hello', raw: { uuid: 'replay-answer',
        message: { content: [{ type: 'text', text: 'Hello' }] } } },
    ]), 10);
    window.onStreamStart?.('replay', '5');
    window.onContentDelta?.('Hello');
  });
  const transcript = page.locator('.messages-container');
  await expect(transcript).toContainText('HelloHello');
  await page.evaluate(() => window.onContentDelta?.(' again'));
  await expect(transcript).toContainText('HelloHello again');
  await page.evaluate(() => window.onStreamEnd?.());
  await expect(transcript).toContainText('HelloHello again');
});

test('stopping a reloaded stream immediately keeps its queued transcript and last suffix', async ({ page }) => {
  await page.evaluate(() => {
    window.onStreamStart?.('replay', '5');
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'Greeting request' },
      { type: 'assistant', content: 'Hello', raw: { uuid: 'pending-answer',
        message: { content: [{ type: 'text', text: 'Hello' }] } } },
    ]), 10);
    window.onContentDelta?.(' there');
    window.onStreamEnd?.(11);
  });
  const transcript = page.locator('.messages-container');
  await expect(transcript).toContainText('Greeting request');
  await expect(transcript).toContainText('Hello there');
});

test('reconnect finishes one visible reply before the full replay snapshot arrives', async ({ page }) => {
  await page.evaluate(() => {
    window.onStreamStart?.('', '', '', '7');
    window.onContentDelta?.('Opening');
  });
  const replies = page.locator('.message.assistant');
  await expect(replies).toContainText('Opening');
  await page.evaluate(() => {
    window.onStreamStart?.('replay', JSON.stringify({ content: 'Opening', boundaries: [] }), '40', '7');
    window.onContentDelta?.(' finished');
    window.onStreamEnd?.('-1');
  });
  await expect(replies).toHaveCount(1);
  await expect(replies).toContainText('Opening finished');
  await page.evaluate(() => window.updateMessages?.(JSON.stringify([
    { type: 'user', content: 'Greeting request' },
    { type: 'assistant', content: 'Opening', raw: { message: { content: [{ type: 'text', text: 'Opening' }] } } },
  ]), '40'));
  await expect(page.locator('.messages-container')).toContainText('Greeting request');
  await expect(replies).toHaveCount(1);
  await expect(replies).toContainText('Opening finished');
});

test('remote session reconciliation repairs a missed terminal while keeping the input document', async ({ page, context }, testInfo) => {
  await page.evaluate(() => {
    window.setSessionId?.('remote-reconnect-fixture');
    window.showLoading?.('true');
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify([
      { type: 'assistant', content: 'before disconnect', raw: { uuid: 'remote-answer' } },
    ]), 100);
  });
  await expect(page.locator('.stop-button')).toBeVisible();
  const input = page.locator('.input-editable');
  await input.fill('中文草稿 keep editing');
  const originalInput = await input.elementHandle();
  await input.evaluate((element) => {
    element.focus();
    const range = document.createRange();
    range.setStart(element.firstChild!, 2);
    range.collapse(true);
    getSelection()!.removeAllRanges();
    getSelection()!.addRange(range);
  });
  await context.setOffline(true);
  // The backend finishes while its callbacks cannot reach the client. On resume Java
  // replays this authoritative snapshot into the same page, rather than reloading it.
  await context.setOffline(false);
  await page.evaluate(() => {
    window.onStreamEnd?.();
    window.showLoading?.('false');
    window.updateMessages?.(JSON.stringify([
      { type: 'assistant', content: 'completed while disconnected', raw: { uuid: 'remote-answer' } },
    ]), 101);
    window.onTabActivated?.(true);
  });
  await expect(page.locator('.messages-container')).toContainText('completed while disconnected');
  await expect(page.locator('.stop-button')).toHaveCount(0);
  await expect(input).toHaveText('中文草稿 keep editing');
  await expect(input).toBeFocused();
  expect(await originalInput!.evaluate((element) => element === document.querySelector('.input-editable'))).toBe(true);
  expect(await input.evaluate(() => getSelection()!.anchorOffset)).toBe(2);
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter((message) => message.startsWith('frontend_ready:')).length)).toBe(1);
  await page.screenshot({ path: testInfo.outputPath('remote-state-reconciled.png') });
});

for (const includesReply of [false, true]) {
  const ending = includesReply ? 'assistant' : 'user';
  test(`a shorter Claude snapshot ending with the ${ending} keeps repeated sends in their own turns`, async ({ page }) => {
    const question = { type: 'user', content: 'Start', raw: { uuid: 'question' } };
    const first = { type: 'user', content: '继续', raw: { uuid: 'first-follow-up' } };
    const reply = { type: 'assistant', content: 'Second reply' };
    // Both replays coalesce enough fragments to end just before the original position of the first “继续”.
    const parts = includesReply ? ['First', ' reply', '.'] : ['First', ' reply'];
    const history = [question, ...parts.map(content => ({ type: 'assistant', content })), first, reply];
    await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages), 1), history);
    await expect(page.locator('.message.assistant').last()).toContainText('Second reply');

    const input = page.locator('.input-editable');
    await input.fill('继续');
    await input.press('Enter');
    await expect.poll(() => sentMessages(page)).toEqual(['继续']);
    const users = page.locator('.message.user');
    await expect(users.locator('.message-content')).toHaveText(['Start', '继续', '继续']);
    const newestAnchor = await users.last().getAttribute('data-message-anchor-id');
    expect(newestAnchor).toBeTruthy();

    // The changed text ensures we observe the replay, even if its visible order stays the same.
    const replay = [question, { type: 'assistant', content: 'First reply (merged)' }, first];
    if (includesReply) replay.push(reply);
    await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages), 2), replay);
    await expect(page.locator('.message .message-content')).toHaveText([
      'Start', 'First reply (merged)', '继续', 'Second reply', '继续',
    ]);
    expect(await users.last().getAttribute('data-message-anchor-id')).toBe(newestAnchor);
  });
}

test('Claude compaction keeps identical answers separate through stop and history replay', async ({ page }) => {
  const question = { type: 'user', content: 'Check twice' };
  const reply = (content: string) => ({ type: 'assistant', content, raw: { message: { content: [{ type: 'text', text: content }] } } });
  const answer = reply('Checked.');
  const boundary = { type: 'system', content: '', raw: { subtype: 'compact_boundary' } };
  await page.evaluate(prompt => {
    window.updateMessages!(JSON.stringify([prompt]), 1);
    window.onStreamStart!();
    window.onContentDelta!('Checked.');
  }, question);
  const replies = page.locator('.message.assistant .message-content');
  await expect(replies).toHaveText(['Checked.']);
  await page.evaluate(rows => {
    window.onCompactionBoundary!();
    window.updateMessageTail!(JSON.stringify(rows), 1, 2);
    window.onContentDelta!('Checked.');
  }, [answer, boundary]);
  await expect(replies).toHaveText(['Checked.', 'Checked.']);
  await page.evaluate(rows => {
    window.updateMessages!(JSON.stringify(rows), 3);
    window.onStreamEnd!('3');
  }, [question, answer, boundary, reply('Checked. Again.')]);
  await expect(replies).toHaveText(['Checked.', 'Checked. Again.']);
  await page.evaluate(rows => window.updateMessages!(JSON.stringify(rows), 4),
    [question, answer, boundary, answer, { type: 'user', content: 'Next question' }]);
  await expect(page.locator('.message.user').last()).toContainText('Next question');
  await expect(replies).toHaveText(['Checked.', 'Checked.']);
});

test('Claude compaction replays a multi-row segment once when the final snapshot and stop arrive together', async ({ page }) => {
  const reply = (uuid: string, text: string) => ({
    type: 'assistant', content: text, raw: { uuid, message: { content: [{ type: 'text', text }] } },
  });
  const snapshot = JSON.stringify([
    { type: 'user', content: 'Question' }, reply('a', 'A'), reply('b', 'B'),
    { type: 'system', raw: { subtype: 'compact_boundary', uuid: 'cut' } },
    { type: 'user', content: 'Summary', raw: { isCompactSummary: true, uuid: 'summary' } },
    reply('final', 'Result.'),
  ]);
  await page.evaluate(json => {
    window.onStreamStart!('replay', JSON.stringify({ content: 'Result.' }), '40');
    window.updateMessages!(json, 40);
  }, snapshot);
  const replies = page.locator('.message.assistant .message-content');
  await expect(replies.last()).toHaveText('Result.');
  await page.evaluate(json => {
    window.updateMessages!(json, 41);
    window.onStreamEnd!('41');
  }, snapshot);
  await expect(page.locator('.message-duration-value')).toHaveCount(1);
  expect((await replies.allTextContents()).join('')).toBe('ABResult.');
});

test('Claude compaction retains a single final reply and footer after regrouping and repeated prefixes', async ({ page }) => {
  const question = { type: 'user', content: 'Check', raw: { timestamp: 1000 } };
  const answer = (uuid: string, content: string, timestamp = 2000) => ({
    type: 'assistant', content, raw: { uuid, timestamp, message: {
      id: uuid, usage: { output_tokens: 1 }, content: [{ type: 'text', text: content }],
    } },
  });
  const cut = [
    { type: 'system', raw: { subtype: 'compact_boundary' } },
    { type: 'user', content: 'Summary', raw: { isCompactSummary: true } },
  ];
  const final = answer('final', 'Result.', 4000);
  const deliver = (rows: unknown[]) => page.evaluate(list => window.updateMessages!(JSON.stringify(list)), rows);
  const replies = page.locator('.message.assistant .message-content');
  await deliver([question, answer('a', 'A'), answer('b', 'B'), answer('c', 'C'), ...cut, final]);
  await expect(replies.last()).toHaveText('Result.');
  const prefix = [question, answer('a', 'ABC'), ...cut];
  await deliver([...prefix, final]);
  await expect(replies).toHaveText(['ABC', 'Result.']);
  for (let i = 0; i < 2; i++) {
    await deliver(prefix);
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(replies).toHaveText(['ABC', 'Result.']);
    await expect(page.locator('.message-duration-value')).toHaveText(['0:03']);
    await expect(page.locator('.message.assistant').last().locator('.message-duration-tokens')).toHaveText('0 in / 2 out');
  }

  // The prefix grows past the old row count but still ends one answer early.
  const toolRows = [
    { type: 'assistant', raw: { message: { content: [{ type: 'tool_use', id: 't', name: 'Read', input: {} }] } } },
    { type: 'user', raw: { message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'ok' }] } } },
  ];
  await deliver([...prefix, ...toolRows, final]);
  await expect(replies.getByText('Read', { exact: true })).toHaveCount(1);
  await expect(page.locator('.message-duration-value')).toHaveText(['0:03']);
  await deliver([question, answer('a', 'A'), answer('b', 'B'), answer('c', 'C'), ...cut, ...toolRows]);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(replies.getByText('Result.', { exact: true })).toHaveCount(1);
  await expect(page.locator('.message-duration-value')).toHaveText(['0:03']);
});

test('Claude follow-up keeps Stop and holds queued input until the runtime is idle', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId?.('claude-follow-up');
    window.onClaudeFollowUpActivity?.('claude-follow-up', 'true');
  });
  const stop = page.locator('.stop-button');
  await expect(stop).toBeVisible();

  const editable = page.locator('.input-editable');
  await editable.fill('Continue after the follow-up');
  await editable.press('Enter');
  await expect(editable).toBeEmpty();
  expect(await sentMessages(page)).toEqual([]);

  await stop.click();
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message === 'interrupt_session:').length)).toBe(1);
  await expect(stop).toBeVisible();
  expect(await sentMessages(page)).toEqual([]);

  await page.evaluate(() => window.onClaudeFollowUpActivity?.('claude-follow-up', 'false'));
  await expect.poll(() => sentMessages(page)).toEqual(['Continue after the follow-up']);
});

test('Claude renders a fast follow-up after the foreground final snapshot', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId?.('claude-follow-up');
    window.showLoading?.('true');
    window.onStreamStart?.();
    window.onContentDelta?.('The task started.');
  });
  const messages = page.locator('.messages-container');
  await expect(messages).toContainText('The task started.');

  await page.evaluate(() => {
    window.onClaudeFollowUpActivity?.('claude-follow-up', 'true');
    window.onInterTurnMessage?.(JSON.stringify({
      sessionId: 'claude-follow-up',
      message: {
        type: 'assistant', uuid: 'follow-up-report',
        message: { role: 'assistant', content: [{ type: 'text', text: 'The task finished.' }] },
      },
    }));
    window.onClaudeFollowUpActivity?.('claude-follow-up', 'false');
  });
  await expect(messages.getByText('The task finished.')).toHaveCount(0);

  await page.evaluate(() => {
    window.updateMessages?.(JSON.stringify([
      { type: 'assistant', content: 'The task started.', raw: { uuid: 'first-reply' } },
    ]), 100);
    window.onStreamEnd?.(100);
  });
  await expect(messages).toContainText(/The task started\.[\s\S]*The task finished\./);
  await expect(messages.getByText('The task finished.')).toHaveCount(1);
});

test('Codex compact waits like a message and releases queued input only at its terminal', async ({ page }) => {
  await switchToCodex(page);

  const editable = page.locator('.input-editable');
  await submitCodexCompact(page);
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter((message) => message.startsWith('codex_compact:')).length)).toBe(1);
  const compactRequest = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .find(message => message.startsWith('codex_compact:'))!);
  expect(JSON.parse(compactRequest.slice('codex_compact:'.length)).requestId).toEqual(expect.any(String));
  expect(await sentMessages(page)).toEqual([]);
  await expect(page.locator('.waiting-indicator')).toContainText('Compacting context');
  await expect(page.locator('.stop-button')).toBeVisible();
  await expect(page.locator('.toast-container')).not.toContainText('Codex is compacting');

  await editable.fill('continue after compact');
  await editable.press('Enter');
  expect(await sentMessages(page)).toEqual([]);
  await page.evaluate(request => window.onCodexInteractionResponse?.(JSON.stringify({ ...request,
    requestType: 'codex_compact', success: true })), JSON.parse(compactRequest.slice('codex_compact:'.length)));
  await expect.poll(() => sentMessages(page)).toEqual(['continue after compact']);
});

test('Codex compact Stop and stale replies keep the conversation waiting for its terminal', async ({ page }, testInfo) => {
  await switchToCodex(page);
  await page.evaluate(() => window.setSessionId?.('compact-stop-thread'));
  const editable = page.locator('.input-editable');
  await submitCodexCompact(page);
  await expect(page.locator('.waiting-indicator')).toContainText('Compacting context');
  const request = await page.evaluate(() => {
    const value = (window as InputTestWindow).__bridgeMessages.find(message => message.startsWith('codex_compact:'))!;
    return JSON.parse(value.slice('codex_compact:'.length));
  });
  await page.evaluate(request => {
    window.showLoading?.('false');
    window.onCodexInteractionResponse?.(JSON.stringify({ ...request, requestId: 'previous-compact',
      requestType: 'codex_compact', success: true }));
  }, request);
  await expect(page.locator('.waiting-indicator')).toContainText('Compacting context');
  await page.locator('.stop-button').click();
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message === 'interrupt_session:').length)).toBe(1);
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await page.screenshot({ path: `../.workflow/compact-waiting-${testInfo.project.name}.png` });
  await page.evaluate(request => window.onCodexInteractionResponse?.(JSON.stringify({ ...request,
    requestType: 'codex_compact', success: false, outcome: 'interrupted' })), request);
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.stop-button')).toHaveCount(0);
  expect(await sentMessages(page)).toEqual([]);
  await expect(page.locator('.toast-container')).not.toContainText('compact');
});

for (const source of ['legacy', 'native'] as const) {
  test(`Codex retries an incomplete history page without losing the visible turn (${source})`, async ({ page }) => {
    await switchToCodex(page);
    const deliver = (pageId: 'initial' | 'interrupted' | 'retry') =>
      page.evaluate(({ pageId, source }) => {
        const sessionId = 'reset-thread';
        const initial = pageId === 'initial';
        const prepend = source === 'native' && !initial;
        if (initial) window.setSessionId!(sessionId);
        const info = {
          pageId, sessionId, source, mode: prepend ? 'prepend' : 'replace',
          fromTurn: initial ? 1 : 0, toTurn: prepend ? 1 : 2, totalTurns: 2, hasMore: initial,
          cursorReset: !initial && !prepend, loadedMessageCount: initial || prepend ? 1 : 2,
          cursor: initial ? 'cursor-1' : null, requestCursor: prepend ? 'cursor-1' : null,
        };
        const rows = initial ? ['visible turn'] : prepend ? ['earlier turn'] : ['earlier turn', 'visible turn'];
        if (pageId === 'interrupted') rows.pop();
        window.beginCodexHistoryPage!(JSON.stringify(info));
        if (rows.length) {
          window.appendCodexHistoryPageBatch!(pageId, JSON.stringify(rows.map(content => ({ type: 'user', content }))));
        }
        window.completeCodexHistoryPage!(JSON.stringify(info));
      }, { pageId, source });
    await deliver('initial');
    const turns = page.locator('.message.user .message-content');
    const earlier = page.locator('.collapsed-messages-indicator');
    const requests = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
      .filter(line => line.startsWith('load_codex_history_page:'))
      .map(line => JSON.parse(line.slice('load_codex_history_page:'.length))));
    const expected = source === 'native' ? { cursor: 'cursor-1' } : { beforeTurn: 1 };
    await expect(turns).toHaveText(['visible turn']);
    await earlier.click();
    await expect.poll(requests).toMatchObject([expected]);
    await deliver('interrupted');
    await expect(turns).toHaveText(['visible turn']);
    await earlier.click();
    await expect.poll(requests).toMatchObject([expected, expected]);
    await deliver('retry');
    await expect(turns).toHaveText(['earlier turn', 'visible turn']);
    await expect(earlier).toHaveCount(0);
  });
}

test('Codex keeps a snapshot received before a cursor reset starts and retries the same cursor', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId!('reset-thread');
    const info = JSON.stringify({ pageId: 'current', sessionId: 'reset-thread', mode: 'replace',
      fromTurn: 30, toTurn: 31, totalTurns: 31, hasMore: true, loadedMessageCount: 1, source: 'legacy' });
    window.beginCodexHistoryPage!(info);
    window.appendCodexHistoryPageBatch!('current', '[{"type":"user","content":"from-file"}]');
    window.completeCodexHistoryPage!(info);
  });
  const turns = page.locator('.message.user .message-content');
  const earlier = page.locator('.collapsed-messages-indicator');
  const requests = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(line => line.startsWith('load_codex_history_page:'))
    .map(line => JSON.parse(line.slice('load_codex_history_page:'.length))));
  await earlier.click();
  const [first] = await requests();
  await page.evaluate(() => {
    window.updateMessages!(JSON.stringify(['from-file', 'sent'].map(content => ({ type: 'user', content }))), 20);
  });
  await expect(turns).toHaveText(['from-file', 'sent']);
  await page.evaluate(sequenceAtRequest => {
    const json = '[{"type":"user","content":"from-file"}]';
    const page = { pageId: 'stale', sessionId: 'reset-thread', mode: 'replace' };
    window.beginCodexHistoryPage!(JSON.stringify({ ...page, serializedChars: json.length, sequenceAtRequest }));
    window.appendCodexHistoryPageBatch!('stale', json, '0');
    window.completeCodexHistoryPage!(JSON.stringify({ ...page, source: 'legacy', fromTurn: 0, toTurn: 1,
      totalTurns: 1, hasMore: false, cursorReset: true, loadedMessageCount: 1, batchCount: 1 }));
  }, first.sequenceAtRequest);
  await expect(turns).toHaveText(['from-file', 'sent']);
  await earlier.click();
  expect(await requests()).toMatchObject([
    { beforeTurn: 30, sequenceAtRequest: 0 },
    { beforeTurn: 30, sequenceAtRequest: 20 },
  ]);
});

test('Codex growing item snapshots render before stream end after history restore', async ({ page }, testInfo) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId?.('live-snapshot-thread');
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'live-history', sessionId: 'live-snapshot-thread', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('live-history', JSON.stringify([
      { type: 'user', content: 'continue from history', raw: { uuid: 'live-user' } },
    ]));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'live-history', sessionId: 'live-snapshot-thread', mode: 'replace',
      source: 'native', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: 1 }));
    window.showLoading?.('true');
    window.onStreamStart?.();
  });
  await expect(page.locator('.stop-button')).toBeVisible();
  const publish = async (text: string, sequence: number) => page.evaluate(({ text, sequence }) => {
    const raw = { uuid: 'live-answer', codexItemId: 'answer', codexSnapshot: true,
      codexThreadId: 'live-snapshot-thread', codexTurnId: 'live-turn',
      message: { content: [{ type: 'text', text }] } };
    window.updateMessageTail?.(JSON.stringify([{ type: 'assistant', content: text, raw }]), 1, sequence);
  }, { text, sequence });
  await publish('Streaming first portion', 20001);
  await expect(page.locator('.messages-container')).toContainText('Streaming first portion');
  await publish('Streaming first portion and the next portion', 20002);
  await expect(page.locator('.messages-container')).toContainText('Streaming first portion and the next portion');
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await expect(page.locator('.stop-button')).toBeVisible();
  await page.screenshot({ path: `../.workflow/codex-round26-stream-${testInfo.project.name}.png` });
  await page.evaluate(() => window.onStreamEnd?.());
  await expect(page.locator('.stop-button')).toHaveCount(0);
  await expect(page.locator('.messages-container')).toContainText('Streaming first portion and the next portion');
});

test('Codex reported round26 wrappers render evaluated edits and MCP receipts without exec', async ({ page }) => {
  const fixturePath = process.env.CODEX_ROUND26_WRAPPER_FIXTURE;
  test.skip(!fixturePath, 'Private screenshot receipts are only supplied to the local audit run');
  const { readFile } = await import('node:fs/promises');
  const messages = JSON.parse(await readFile(fixturePath!, 'utf8'));
  await switchToCodex(page);
  await page.evaluate((messages) => {
    window.setSessionId?.('round26-receipts');
    window.updateMessages?.(JSON.stringify(messages));
  }, messages);
  await expect(page.locator('.messages-container')).toContainText('Open In Codex');
  await expectCommandBatch(page, 3);
  await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
  await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(3);
  await page.evaluate((messages) => {
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'round26', sessionId: 'round26-receipts', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('round26', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'round26', sessionId: 'round26-receipts', mode: 'replace',
      source: 'native', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, messages);
  await expect(page.locator('.messages-container')).toContainText('Open In Codex');
  await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
});

test('Codex image generation shares typed image results and native failure state on reload', async ({ page }) => {
  await switchToCodex(page);
  const data = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 16; canvas.height = 16;
    canvas.getContext('2d')!.fillRect(0, 0, 16, 16);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const items = [
    { id: 'generated', type: 'imageGeneration', revisedPrompt: 'A fixture square',
      status: 'completed', result: data, savedPath: '/tmp/native-gen.png', transparentBackground: false },
    { id: 'generation-failed', type: 'imageGeneration', status: 'failed', result: '',
      failure: { type: 'usageLimitExceeded', limitId: 'image-generation', resetsAt: 1000 } },
  ];
  const project = (items: Record<string, unknown>[]) => items.flatMap(item => projectCodexItemMessages(item,
    { threadId: 'native-generation', turnId: 'generation-turn', authoritative: true })
    .map(raw => ({ type: raw.type, raw })));
  const complete = project(items);
  await page.evaluate(messages => {
    window.setSessionId?.('native-generation');
    window.updateMessages?.(JSON.stringify(messages));
  }, project(items.map(item => ({ ...item, status: 'in_progress', result: '', savedPath: null, failure: null }))));
  const cards = page.locator('.task-container').filter({ has: page.locator('.tool-title-text').filter({ hasText: /image ?generation/i }) });
  await expect(cards).toHaveCount(2);
  await expect(cards.locator('.tool-status-indicator.pending')).toHaveCount(2);
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), complete);
  const checkResults = async () => {
    await expect(cards).toHaveCount(2);
    await expect(cards.locator('.tool-status-indicator.pending')).toHaveCount(0);
    await expect(cards.first().locator('.tool-status-indicator.completed')).toHaveCount(1);
    await expect(cards.last().locator('.tool-status-indicator.error')).toHaveCount(1);
    await expect(cards.first()).toContainText('native-gen.png');
    await cards.first().locator('.tool-title-text').click();
    await expect(cards.first().locator('img')).toHaveAttribute('src', `data:image/png;base64,${data}`);
    await cards.first().locator('.message-image-block').click();
    await expectCenteredPreview(page);
    await page.locator('.image-preview-close').click();
    await expect(cards.first().locator('.message-image-block')).toBeFocused();
    await cards.last().locator('.tool-title-text').click();
    await expect(cards.last()).toContainText('usageLimitExceeded');
  };
  await checkResults();
  await page.reload();
  await switchToCodex(page);
  await page.evaluate(messages => {
    window.setSessionId?.('native-generation');
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'generation-page', sessionId: 'native-generation', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('generation-page', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'generation-page', sessionId: 'native-generation', mode: 'replace',
      source: 'native', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, complete);
  await checkResults();
});

test('Codex native error notice remains visible while its stream continues to the turn terminal', async ({ page }) => {
  await switchToCodex(page);
  const project = (text: string) => projectCodexItemMessages({ id: 'warning-body', type: 'agentMessage', text },
    { threadId: 'warning-root', turnId: 'warning-turn', authoritative: true }).map(raw => ({ type: raw.type, raw }));
  await page.evaluate(messages => {
    window.setSessionId?.('warning-root');
    window.showLoading?.('true');
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify(messages));
  }, project('Before the native retry notice'));
  await expect(page.locator('.stop-button')).toBeVisible();
  await emitCodexRuntimeEvent(page, { kind: 'nativeWarning', rootThreadId: 'warning-root', threadId: 'warning-root',
    payload: { message: 'Native upstream retry reason', willRetry: true } });
  await expect(page.getByText('Native upstream retry reason', { exact: true })).toBeVisible();
  await emitCodexRuntimeEvent(page, { kind: 'nativeWarning', rootThreadId: 'other-root', threadId: 'other-root',
    payload: { message: 'Other chat retry reason', willRetry: true } });
  await expect(page.getByText('Other chat retry reason', { exact: true })).toHaveCount(0);
  await expect(page.locator('.stop-button')).toBeVisible();
  await page.evaluate(messages => {
    window.updateMessages?.(JSON.stringify(messages));
    window.onStreamEnd?.();
    window.showLoading?.('false');
  }, project('Message after the native retry notice'));
  await expect(page.locator('.messages-container')).toContainText('Message after the native retry notice');
  await expect(page.locator('.stop-button')).toHaveCount(0);
});

for (const source of ['public', 'reported'] as const) {
  test(`Codex indexed command batch ${source} keeps its cards and terminal results on reload`, async ({ page }, testInfo) => {
    const fixturePath = process.env.CODEX_INDEXED_RESULTS_FIXTURE;
    test.skip(source === 'reported' && !fixturePath, 'Private screenshot receipts are only supplied to the local audit run');
    const threadId = 'indexed-results';
    const project = (status: string) => [
      { id: 'indexed-first', type: 'commandExecution', command: 'pwsh.exe -Command "Get-Content ./notes.md"',
        status, aggregatedOutput: 'Read fixture notes', exitCode: status === 'inProgress' ? null : 0 },
      { id: 'indexed-second', type: 'commandExecution', command: 'pwsh.exe -Command "npm test"',
        status: status === 'inProgress' ? status : 'failed', aggregatedOutput: 'Fixture checks failed',
        exitCode: status === 'inProgress' ? null : 1 },
    ].flatMap(item => projectCodexItemMessages(item, { threadId, turnId: 'indexed-turn', authoritative: true })
      .map(raw => ({ type: raw.type, raw })));
    const fixture = source === 'reported' ? JSON.parse(readFileSync(fixturePath!, 'utf8'))
      : { preview: project('inProgress'), complete: project('completed') };
    await switchToCodex(page);
    await page.evaluate(({ messages, threadId }) => {
      window.setSessionId?.(threadId);
      window.updateMessages?.(JSON.stringify(messages));
    }, { messages: fixture.preview, threadId });
    const batch = page.locator('.inline-activity');
    await expect(batch).toHaveCount(1);
    await expect(batch.locator('.activity-row[data-kind="command"]')).toHaveCount(2);
    await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), fixture.complete);
    const checkComplete = async () => {
      await expect(batch).toHaveCount(1);
      await expect(batch.locator('.activity-row[data-kind="command"]')).toHaveCount(2);
      await expect(batch.locator('.activity-row.pending')).toHaveCount(0);
      await expect(batch.locator('.activity-row.completed')).toHaveCount(source === 'public' ? 1 : 2);
      await expect(batch.locator('.activity-row.error')).toHaveCount(source === 'public' ? 1 : 0);
      await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
      await expect(batch.locator('.activity-label').first()).not.toContainText('pwsh');
      await batch.locator('.activity-toggle').first().click();
      await expect(batch.locator('.activity-output').first()).not.toHaveText('');
      await batch.locator('.activity-toggle').first().click();
    };
    await checkComplete();
    await page.reload();
    await switchToCodex(page);
    await page.evaluate(({ messages, threadId }) => {
      window.setSessionId?.(threadId);
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'indexed-page', sessionId: threadId, mode: 'replace' }));
      window.appendCodexHistoryPageBatch?.('indexed-page', JSON.stringify(messages));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'indexed-page', sessionId: threadId, mode: 'replace',
        source: 'native', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
    }, { messages: fixture.complete, threadId });
    await checkComplete();
    await page.screenshot({ path: `../.workflow/codex-indexed-${source}-${testInfo.project.name}.png` });
  });
}

test('Codex authoritative empty item clears an earlier streamed body through terminal cleanup', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId?.('empty-snapshot-thread');
    window.showLoading?.('true');
    window.onStreamStart?.();
    const raw = { uuid: 'empty-body', codexItemId: 'empty-body', codexSnapshot: true,
      codexThreadId: 'empty-snapshot-thread', codexTurnId: 'empty-turn',
      message: { content: [{ type: 'text', text: 'Earlier streamed body' }] } };
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: 'Earlier streamed body', raw }]));
  });
  await expect(page.locator('.messages-container')).toContainText('Earlier streamed body');
  await page.evaluate(() => {
    const raw = { uuid: 'empty-body', codexItemId: 'empty-body', codexSnapshot: true, codexAuthoritative: true,
      codexThreadId: 'empty-snapshot-thread', codexTurnId: 'empty-turn',
      message: { content: [{ type: 'text', text: '' }] } };
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: '', raw }]));
    window.onStreamEnd?.();
  });
  await expect(page.locator('.messages-container')).not.toContainText('Earlier streamed body');
  await expect(page.locator('.stop-button')).toHaveCount(0);
});

test('Codex mixed image and command batches render each recorded tool live and in history', async ({ page }, testInfo) => {
  await switchToCodex(page);
  const fixturePath = process.env.CODEX_MIXED_IMAGE_COMMAND_FIXTURE;
  const screenshot = 'file:///workspace/preview%20%E9%A1%B9%E7%9B%AE/first.png';
  const messages = fixturePath ? JSON.parse(readFileSync(fixturePath, 'utf8')) : ['first', 'second', 'command'].flatMap((name, index) => [
    { type: 'assistant', content: '', raw: { uuid: name, content: [{ type: 'tool_use', id: name,
      name: index < 2 ? 'imageView' : 'bash', input: index < 2 ? { path: index === 0 ? screenshot : 'second.png' } : { command: 'npm test' } }] } },
    { type: 'user', content: '[tool_result]', raw: { uuid: `${name}-result`, content: [{ type: 'tool_result',
      tool_use_id: name, content: index < 2 ? '' : 'HtmlMatches: true', is_error: false }] } },
  ]);
  const load = async (history: boolean) => page.evaluate(({ messages, history }) => {
    const sessionId = 'mixed-images-root';
    window.setSessionId?.(sessionId);
    if (history) {
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'mixed-images', sessionId, mode: 'replace' }));
      window.appendCodexHistoryPageBatch?.('mixed-images', JSON.stringify(messages));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'mixed-images', sessionId, mode: 'replace',
        source: 'legacy', hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
    } else {
      window.onStreamStart?.();
      window.updateMessages?.(JSON.stringify(messages));
      window.onStreamEnd?.();
    }
  }, { messages, history });
  for (const history of [false, true]) {
    await load(history);
    await expect(page.locator('.activity-row[data-kind="image"]')).toHaveCount(2);
    await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
    await expect(page.locator('.activity-row.pending')).toHaveCount(0);
    await expect(page.locator('.activity-row.completed')).toHaveCount(3);
    if (!fixturePath) {
      const row = page.locator('.activity-row[data-tool-id="first"]');
      const toggle = row.locator('.activity-toggle');
      await toggle.click();
      const requested = await page.evaluate(src => {
        const prefix = 'preview_local_image:';
        const message = (window as InputTestWindow).__bridgeMessages.findLast(value => value.startsWith(prefix));
        if (!message) return;
        const { requestId, path } = JSON.parse(message.slice(prefix.length));
        window.dispatchEvent(new CustomEvent('java-local-image-preview', { detail: { requestId, src } }));
        return path;
      }, 'data:image/png;base64,' + readFileSync('../docs/illustrations/shots/zh/chat-dark.png', 'base64'));
      expect(requested).toBe(screenshot);
      const thumbnail = row.locator('.message-image-block');
      await expect(thumbnail).toBeVisible();
      await expect.poll(() => thumbnail.locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
      if (history) await row.screenshot({ path: testInfo.outputPath('local-screenshot.png'), animations: 'disabled' });
      await thumbnail.click();
      await expectCenteredPreview(page);
      await page.keyboard.press('Escape');
      await expect(thumbnail).toBeFocused();
      await toggle.click();
    }
  }
  await page.screenshot({ path: `../.workflow/mixed-images-command-${testInfo.project.name}.png` });
});

test('Codex compact displays its native boundary and reports completion or writer rejection', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => window.setSessionId?.('compact-feedback-thread'));
  await submitCodexCompact(page);
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('codex_compact:')).length)).toBe(1);
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.find(message => message.startsWith('codex_compact:'))!;
    const request = JSON.parse(sent.slice('codex_compact:'.length));
    const raw = { uuid: 'compact-boundary', codexItemId: 'compact-boundary', codexSnapshot: true, isCompactSummary: true,
      summarizeMetadata: { native: true, status: 'completed', trigger: 'manual' },
      message: { content: [{ type: 'text', text: '' }] } };
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: '', raw }]));
    window.onCodexInteractionResponse?.(JSON.stringify({ requestType: 'codex_compact', requestId: request.requestId,
      threadId: 'compact-feedback-thread', success: true }));
  });
  await expect(page.locator('.native-compaction-boundary')).toContainText('Context compacted');
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.toast-container')).not.toContainText('Context compacted');
  await submitCodexCompact(page);
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('codex_compact:')).length)).toBe(2);
  await page.evaluate(() => {
    window.onStreamEnd?.();
    window.showLoading?.('false');
  });
  await expect(page.locator('.waiting-indicator')).toContainText('Compacting context');
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('codex_compact:')).at(-1)!;
    const request = JSON.parse(sent.slice('codex_compact:'.length));
    window.onCodexInteractionResponse?.(JSON.stringify({ requestType: 'codex_compact', requestId: request.requestId,
      threadId: 'compact-feedback-thread', success: false, error: 'thread already has an active writer' }));
  });
  await expect(page.getByText('Codex conversation is in use', { exact: true })).toBeVisible();
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.toast-container')).not.toContainText('Compaction failed');
  await submitCodexCompact(page);
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('codex_compact:')).length)).toBe(3);
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('codex_compact:')).at(-1)!;
    const request = JSON.parse(sent.slice('codex_compact:'.length));
    window.onCodexInteractionResponse?.(JSON.stringify({ requestType: 'codex_compact', requestId: request.requestId,
      threadId: 'compact-feedback-thread', success: false, outcome: 'interrupted', error: 'codex.compact failed' }));
  });
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.toast-container')).not.toContainText('Compaction interrupted');
  await expect(page.locator('.toast-container')).not.toContainText('codex.compact failed');
});

test('Codex Java-reported writer failure ends the wait and allows the next submission', async ({ page }, testInfo) => {
  await switchToCodex(page);
  await page.evaluate(() => window.setSessionId?.('native-writer-thread'));
  const editable = page.locator('.input-editable');
  await submitCodexCompact(page);
  await expect(page.locator('.waiting-indicator')).toContainText('Compacting context');
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.find(message => message.startsWith('codex_compact:'))!;
    const request = JSON.parse(sent.slice('codex_compact:'.length));
    const error = 'thread native-writer-thread already has an active writer';
    window.onStreamEnd?.();
    window.updateMessages?.(JSON.stringify([{ type: 'error', content: error, timestamp: new Date().toISOString() }]));
    window.showLoading?.('false');
    window.onCodexInteractionResponse?.(JSON.stringify({ ...request, requestType: 'codex_compact',
      success: false, outcome: 'failed', error, errorReported: true }));
  });
  await expect(page.locator('.messages-container')).toContainText('Another Codex client or chat window owns this conversation’s writer.');
  await expect(page.getByText('Stop the turn in the client using this conversation, then send again after it has ended.', { exact: true })).toHaveCount(0);
  await expect(page.getByText('thread native-writer-thread already has an active writer', { exact: true })).toHaveCount(1);
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.stop-button')).toHaveCount(0);
  await expect(page.locator('.toast-container')).not.toContainText('already has an active writer');
  await page.screenshot({ path: `../.workflow/native-writer-ended-${testInfo.project.name}.png` });
  await editable.fill('continue after failed compact'); await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['continue after failed compact']);
});

test('Codex history separates the reported command batch from an earlier delayed command', async ({ page }, testInfo) => {
  const file = process.env.CODEX_DELAYED_COMMAND_FIXTURE;
  test.skip(!file, 'Requires the local reported history projection');
  const fixture = JSON.parse(readFileSync(file!, 'utf8')) as unknown[];
  await switchToCodex(page);
  for (const history of [false, true]) {
    await page.evaluate(({ messages, history }) => {
      const sessionId = 'delayed-command-root';
      window.setSessionId?.(sessionId);
      if (history) {
        window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'delayed-command-page', sessionId, mode: 'replace' }));
        window.appendCodexHistoryPageBatch?.('delayed-command-page', JSON.stringify(messages));
        window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'delayed-command-page', sessionId, mode: 'replace',
          source: 'legacy', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1,
          loadedMessageCount: messages.length }));
      } else {
        window.updateMessages?.(JSON.stringify(messages));
      }
    }, { messages: fixture, history });
    await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
    await expect(page.locator('.tool-status-indicator.completed, .activity-row.completed')).toHaveCount(3);
    await expect(page.locator('.tool-status-indicator.pending, .activity-row.pending')).toHaveCount(0);
  }
  await page.screenshot({ path: `../.workflow/delayed-commands-${testInfo.project.name}.png` });
});

test('Codex history restores the reported command beside its independent clock receipt', async ({ page }, testInfo) => {
  const file = process.env.CODEX_CLOCK_COMMAND_FIXTURE;
  test.skip(!file, 'Requires the local reported command and clock projection');
  const fixture = JSON.parse(readFileSync(file!, 'utf8')) as unknown[];
  await switchToCodex(page);
  for (const history of [false, true]) {
    await page.evaluate(({ messages, history }) => {
      const sessionId = 'clock-command-root';
      window.setSessionId?.(sessionId);
      if (history) {
        window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'clock-command-page', sessionId, mode: 'replace' }));
        window.appendCodexHistoryPageBatch?.('clock-command-page', JSON.stringify(messages));
        window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'clock-command-page', sessionId, mode: 'replace',
          source: 'legacy', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1,
          loadedMessageCount: messages.length }));
      } else {
        window.updateMessages?.(JSON.stringify(messages));
      }
    }, { messages: fixture, history });
    await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
    await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(1);
    await expect(page.getByText('Clock Curr Time', { exact: true })).toHaveCount(1);
    await expect(page.locator('.tool-status-indicator.completed, .activity-row.completed')).toHaveCount(1);
    await expect(page.locator('.tool-status-indicator.error, .activity-row.error')).toHaveCount(1);
    await expect(page.locator('.tool-status-indicator.pending, .activity-row.pending')).toHaveCount(0);
    await expect(page.locator('.messages-container')).toContainText('2026-10-04 06:32:46 UTC');
  }
  await page.screenshot({ path: `../.workflow/clock-command-${testInfo.project.name}.png` });
});

test('frame recovery restores the stop button for a pending Codex plan without resubmitting', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId?.('running-plan');
    window.onCodexInteractionResponse?.(JSON.stringify({
      requestType: 'codex_plan_in_progress', threadId: 'running-plan', requestId: 'plan-1',
    }));
  });
  await expect(page.locator('.stop-button')).toBeVisible();
  expect(await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('execute_codex_plan:')))).toEqual([]);
  await page.evaluate(() => window.onCodexInteractionResponse?.(JSON.stringify({
    requestType: 'execute_codex_plan', threadId: 'running-plan', requestId: 'plan-1', success: true,
  })));
  await expect(page.locator('.stop-button')).toHaveCount(0);
});

test('Codex plan execution replies follow their submitted request across chats', async ({ page }) => {
  await switchToCodex(page);
  const propose = async (threadId: string) => {
    await page.evaluate(id => window.setSessionId?.(id), threadId);
    // Wait for the old chat's plan to unmount before publishing to the new root.
    await expect(page.locator('.codex-plan-actions')).toHaveCount(0);
    await emitCodexRuntimeEvent(page, { kind: 'planUpdated', threadId, payload: { authoritative: true,
      item: { id: `plan-${threadId}`, threadId, text: `Implement ${threadId}`, authoritative: true } } });
  };
  const lastRequest = () => page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('execute_codex_plan:')).at(-1)!;
    return JSON.parse(sent.slice('execute_codex_plan:'.length)) as { requestId: string; threadId: string };
  });
  await propose('plan-first-root');
  await page.locator('.codex-plan-actions').getByRole('button', { name: 'Execute plan', exact: true }).click();
  const first = await lastRequest();
  await propose('plan-second-root');
  await page.locator('.codex-plan-actions').getByRole('button', { name: 'Execute plan', exact: true }).click();
  const second = await lastRequest();
  await page.evaluate(request => window.onCodexInteractionResponse?.(JSON.stringify({ ...request,
    requestType: 'execute_codex_plan', success: false, error: 'Earlier native failure' })), first);
  await expect(page.locator('.codex-plan-actions').getByRole('button', { name: 'Executing…', exact: true })).toBeDisabled();
  await expect(page.locator('.toast-container')).not.toContainText('Earlier native failure');
  await page.evaluate(request => window.onCodexInteractionResponse?.(JSON.stringify({ ...request,
    requestType: 'execute_codex_plan', success: false, error: 'Native plan changed outside this page' })), second);
  await expect(page.locator('.codex-plan-actions').getByRole('button', { name: 'Execute plan', exact: true })).toBeEnabled();
  await expect(page.locator('.toast-container')).toContainText('Native plan changed outside this page');
  expect(first.requestId).not.toBe(second.requestId);
});

test('Codex native approval is answered once with its typed decision', async ({ page }) => {
  await switchToCodex(page);
  await emitCodexRuntimeEvent(page, {
    kind: 'interactionRequested',
    channelId: 'codex',
    threadId: 'thread-e2e',
    turnId: 'turn-e2e',
    itemId: 'item-approval-e2e',
    interactionKey: 'approval-e2e',
    dialogToken: 'approval-token-e2e',
    deliverySequence: 1,
    payload: {
      method: 'item/commandExecution/requestApproval',
      params: {
        command: 'echo approval fixture',
        cwd: 'E:/project/idea-claude-code-gui',
        reason: 'The fixture needs an explicit decision',
        availableDecisions: ['accept', 'decline', 'cancel'],
      },
    },
  });

  const dialog = page.locator('.permission-dialog-v3');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('echo approval fixture');
  await expect(dialog.locator('.permission-dialog-v3-option')).toHaveCount(3);
  await dialog.locator('.permission-dialog-v3-option').nth(1).click();
  await expect(dialog).toHaveCount(0);

  const responses = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter((message) => message.startsWith('codex_interaction_response:')));
  expect(responses).toHaveLength(1);
  expect(JSON.parse(responses[0].slice('codex_interaction_response:'.length))).toMatchObject({
    interactionKey: 'approval-e2e',
    result: { decision: 'decline' },
  });
});

test.describe('Codex approval placement', () => {
  const threadId = 'approval-thread';
  const command = (id: string) => ({ type: 'commandExecution', id, command: 'echo ' + id, status: 'completed' });
  const paragraph = (text: string) => ({ type: 'agentMessage', id: 'commentary', text });
  const project = (items: object[], turnId = 'first') => items.flatMap(item =>
    projectCodexItemMessages(item, { threadId, turnId, authoritative: true }).map(raw => ({ type: raw.type, raw })));
  const publish = (page: Page, rows: object[]) => page.evaluate(rows => window.updateMessages?.(JSON.stringify([
    { type: 'user', content: 'Check the project' }, ...rows,
  ])), rows);
  const order = (page: Page) => page.locator('.message.assistant .markdown-content, .request-record > summary, .request-pending');

  async function request(page: Page, itemId: string, kind: 'command' | 'permissions' | 'retry', turnId = 'first') {
    const interactionKey = [turnId, itemId, kind].join('-');
    const method = kind === 'permissions' ? 'item/permissions/requestApproval' : 'item/commandExecution/requestApproval';
    const input = kind === 'permissions' ? { permissions: { network: { enabled: true } } }
      : { command: command(itemId).command, approvalId: kind === 'retry' ? 'retry' : null };
    await emitCodexRuntimeEvent(page, {
      kind: 'interactionRequested', channelId: 'codex', threadId, turnId, itemId, interactionKey,
      dialogToken: interactionKey, deliverySequence: 1, payload: { method, params: { threadId, turnId, itemId, ...input } },
    });
  }

  async function decide(page: Page, label: 'Allow Once' | 'Deny') {
    await page.locator('.permission-dialog-v3-option').filter({ hasText: label }).click();
    await expect(page.locator('.permission-dialog-v3')).toHaveCount(0);
  }

  test.beforeEach(async ({ page }) => switchToCodex(page));

  for (const scenario of ['mixed permissions', 'command retry', 'standalone permissions'] as const) {
    test(`a denial stays before the next paragraph and approval for ${scenario}`, async ({ page }) => {
      const standalone = scenario === 'standalone permissions';
      await publish(page, project([{ ...command('a'), status: 'inProgress' }]));
      await expect(page.locator('[data-tool-id="a"]')).toBeVisible();
      await request(page, standalone ? 'p1' : 'a', standalone ? 'permissions' : 'command');
      await decide(page, 'Allow Once');
      if (scenario === 'command retry') await request(page, 'a', 'retry');
      else await request(page, 'p2', 'permissions');
      await decide(page, 'Deny');

      await publish(page, project([command('a'), paragraph('Trying another check'), ...(standalone ? [] : [command('c')])]));
      await expect(page.locator('.message.assistant').last()).toContainText('Trying another check');
      await request(page, standalone ? 'p3' : 'c', standalone ? 'permissions' : 'command');
      await decide(page, 'Allow Once');
      await expect(order(page)).toHaveText([/Allow Once/, /Deny/, /Trying another check/, /Allow Once/]);
    });
  }

  test('a hidden turn start keeps the new request off a reused ID in the previous turn', async ({ page }) => {
    await publish(page, [
      ...project([command('same'), paragraph('End of first turn')]),
      ...project([{ type: 'dynamicToolCall', id: 'stdin', tool: 'write_stdin', arguments: { chars: 'x' } }], 'second'),
    ]);
    await expect(order(page)).toHaveText([/End of first turn/]);
    await request(page, 'same', 'command', 'second');
    await expect(order(page)).toHaveText([/End of first turn/, /Waiting for permission/]);
    await decide(page, 'Deny');
    await expect(order(page)).toHaveText([/End of first turn/, /Deny/]);
  });

  test('folding the leading tool of a row preserves its trailing paragraph before the request', async ({ page }) => {
    await publish(page, [
      ...project([command('a')]),
      // Filtered metadata keeps the snapshots separate until activity grouping.
      { type: 'user', content: 'metadata', raw: { isMeta: true } },
      ...project([command('b'), paragraph('I need additional permissions')]),
    ]);
    await expect(order(page)).toHaveText([/I need additional permissions/]);
    await request(page, 'p', 'permissions');
    await expect(order(page)).toHaveText([/I need additional permissions/, /Waiting for permission/]);
    await decide(page, 'Deny');
    await expect(order(page)).toHaveText([/I need additional permissions/, /Deny/]);
  });
});

test('Codex native secret form masks its editable answer while ordinary fields remain readable', async ({ page }) => {
  await switchToCodex(page);
  await emitCodexRuntimeEvent(page, {
    kind: 'interactionRequested', interactionKey: 'secret-form-e2e', dialogToken: 'secret-form-token', deliverySequence: 1,
    payload: { method: 'mcpServer/elicitation/request', params: { serverName: 'review-fixture', request: {
      mode: 'form', message: 'Provide the requested form values', requestedSchema: { type: 'object',
        properties: { notes: { type: 'string', title: 'Notes' }, token: { type: 'string', title: 'Token', format: 'password' } },
        required: ['token'] },
    } } },
  });
  const dialog = page.locator('.ask-user-question-dialog');
  const input = dialog.getByRole('textbox');
  await expect(dialog).toBeVisible();
  await expect(input).toBeFocused();
  await expect.poll(() => input.evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-text-security'))).toBe('none');
  await input.fill('visible notes');
  await dialog.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(input).toBeFocused();
  await expect.poll(() => input.evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-text-security'))).toBe('disc');
  const secret = 'review-secret\nsecond line';
  await input.fill(secret);
  await expect(input).toHaveValue(secret);
  expect(await page.evaluate(() => Object.values(localStorage).some(entry => entry.includes('review-secret')))).toBe(false);
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(input).toHaveValue('visible notes');
  await expect.poll(() => input.evaluate(element => getComputedStyle(element).getPropertyValue('-webkit-text-security'))).toBe('none');
  await dialog.getByRole('button', { name: 'Next', exact: true }).click();
  await expect(input).toHaveValue(secret);
  await dialog.getByRole('button', { name: 'Submit', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const responses = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('codex_interaction_response:')));
  expect(responses).toHaveLength(1);
  expect(JSON.parse(responses[0].slice('codex_interaction_response:'.length))).toMatchObject({
    interactionKey: 'secret-form-e2e', result: { action: 'accept', content: { notes: 'visible notes', token: secret } },
  });
});

test('Codex approval remains usable after a refused bridge send and submits only its retry', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    const bridge = window as InputTestWindow;
    const previous = bridge.sendToJava;
    let refuseOnce = true;
    bridge.sendToJava = message => {
      if (refuseOnce && message.startsWith('codex_interaction_response:')) {
        refuseOnce = false;
        throw new Error('fixture bridge unavailable');
      }
      previous?.(message);
    };
  });
  await emitCodexRuntimeEvent(page, {
    kind: 'interactionRequested', channelId: 'codex', threadId: 'thread-retry', turnId: 'turn-retry',
    itemId: 'approval-retry', interactionKey: 'approval-retry', dialogToken: 'approval-retry-page', deliverySequence: 1,
    payload: { method: 'item/commandExecution/requestApproval', params: {
      command: 'echo retry fixture', availableDecisions: ['accept', 'decline'],
    } },
  });
  const dialog = page.locator('.permission-dialog-v3');
  const accept = dialog.locator('.permission-dialog-v3-option').first();
  await expect(dialog).toBeVisible();
  await accept.click();
  await expect(dialog).toBeVisible();
  const responses = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('codex_interaction_response:')));
  expect(await responses()).toHaveLength(0);
  await accept.click();
  await expect(dialog).toHaveCount(0);
  const sent = await responses();
  expect(sent).toHaveLength(1);
  expect(JSON.parse(sent[0].slice('codex_interaction_response:'.length))).toMatchObject({
    interactionKey: 'approval-retry', result: { decision: 'accept' },
  });
});

test('Codex authoritative plan event exposes explicit execute and continue actions', async ({ page }) => {
  await switchToCodex(page);
  await emitCodexRuntimeEvent(page, {
    kind: 'planUpdated',
    threadId: 'thread-plan-e2e',
    payload: {
      authoritative: true,
      item: {
        id: 'plan-e2e',
        threadId: 'thread-plan-e2e',
        text: 'Inspect the workspace and report the result',
        authoritative: true,
      },
    },
  });

  const plan = page.locator('.codex-plan-actions');
  await expect(plan).toBeVisible();
  await expect(plan).toContainText('Inspect the workspace and report the result');
  await plan.getByRole('button', { name: /continue adjusting/i }).click();
  await expect(page.locator('.input-editable')).toContainText('Continue refining this plan:');
  await expect(page.locator('.input-editable')).toContainText('Inspect the workspace and report the result');
  await emitCodexRuntimeEvent(page, { kind: 'runtimeReset', rootThreadId: 'thread-plan-e2e' });
  await expect(plan).toHaveCount(0);
});

test('Codex native MCP images and interrupted web searches retain their display results on reload', async ({ page }) => {
  await switchToCodex(page);
  const imageData = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="60"><rect width="80" height="60" fill="blue"/></svg>').toString('base64');
  const project = (item: Record<string, unknown>) => projectCodexItemMessages(item, {
    threadId: 'native-results', turnId: 'native-results-turn', authoritative: true,
  }).map(raw => ({ type: raw.type, raw }));
  const started = project({ id: 'search', type: 'webSearch', query: 'fixture docs', status: 'inProgress' });
  const complete = [
    ...project({ id: 'capture', type: 'mcpToolCall', server: 'fixture', tool: 'capture_preview', status: 'completed',
      result: { content: [{ type: 'text', text: 'Captured native preview' }, { type: 'image', mimeType: 'image/svg+xml', data: imageData },
        { type: 'resource', resource: { uri: 'fixture://sample', text: 'Embedded receipt' } }], structuredContent: { width: 80 } } }),
    ...project({ id: 'search', type: 'webSearch', query: 'fixture docs', status: 'interrupted' }),
  ];
  await page.evaluate(messages => {
    window.setSessionId?.('native-results');
    window.updateMessages?.(JSON.stringify(messages));
  }, started);
  await expect(page.locator('.activity-row.unknown')).toHaveCount(1);
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), complete);
  const capture = page.locator('.task-container').filter({ hasText: 'Capture Preview' });
  await expect(capture.locator('.tool-status-indicator.completed')).toHaveCount(1);
  await capture.locator('.task-header').click();
  await expect(capture.locator('img')).toHaveAttribute('src', `data:image/svg+xml;base64,${imageData}`);
  await expect(capture).toContainText('Captured native preview');
  await expect(capture).toContainText('fixture://sample');
  await expect(capture).toContainText('Embedded receipt');
  await expect(page.locator('.activity-row.pending')).toHaveCount(0);
  await expect(page.locator('.activity-row.error')).toHaveCount(1);
  await page.reload();
  await switchToCodex(page);
  await page.evaluate(messages => {
    window.setSessionId?.('native-results');
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'native-results-page', sessionId: 'native-results', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('native-results-page', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'native-results-page', sessionId: 'native-results', mode: 'replace',
      source: 'native', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, complete);
  await capture.locator('.task-header').click();
  await expect(capture.locator('img')).toHaveAttribute('src', `data:image/svg+xml;base64,${imageData}`);
  await expect(capture).toContainText('Embedded receipt');
  await expect(page.locator('.activity-row.pending')).toHaveCount(0);
  await expect(page.locator('.activity-row.error')).toHaveCount(1);
  await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
});

test('history groups only current CLI rows before deduplication, search and selection', async ({ page }) => {
  await page.getByRole('button', { name: 'History', exact: true }).click();
  await expect(page.locator('.history-header')).toBeVisible();
  await page.evaluate(() => {
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12);
    window.setHistoryData?.({
      success: true,
      provider: 'claude',
      sessions: [
        { sessionId: 'same', title: 'Claude fixture', provider: 'claude', lastTimestamp: yesterday.toISOString(),
          entrypoint: 'sdk-cli', messageCount: 6 },
        { sessionId: 'same', title: 'Codex fixture', provider: 'codex', lastTimestamp: now.toISOString(),
          isFavorited: true, messageCount: 99 },
        { sessionId: 'today', title: 'Recent Claude fixture', provider: 'claude', lastTimestamp: now.toISOString(),
          entrypoint: 'cli', messageCount: 2 },
      ],
    });
    window.setHistoryData?.({ success: true, provider: 'codex', sessions: [] });
  });
  await expect(page.locator('.history-count')).toHaveText('2');
  await expect(page.locator('.history-item-title > span:last-child')).toHaveText(['Recent Claude fixture', 'Claude fixture']);
  await expect(page.locator('.history-group')).toHaveCount(2);
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('searchbox')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('.history-item').first()).toBeFocused();
  await page.getByRole('searchbox').fill('same');
  await expect(page.locator('.history-item-title > span:last-child')).toHaveText(['Claude fixture']);
  await page.getByRole('button', { name: 'More actions' }).click();
  await expect(page.getByRole('menuitem', { name: /convert/i })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('searchbox').fill('');
  await expect(page.locator('.history-group')).toHaveCount(2);
  await page.locator('.history-group').last().click();
  await page.locator('.history-header-actions .history-toolbar-btn').first().click();
  await expect(page.locator('.history-selection-checkbox')).toHaveCount(1);
  await page.locator('.history-header .back-button').click();
  await expect(page.locator('.input-editable')).toBeVisible();
});

test('Codex native history loads through the read-only bridge without a turn prompt', async ({ page }) => {
  await switchToCodex(page);
  await page.getByRole('button', { name: /history/i }).click();
  await expect(page.locator('.history-header')).toBeVisible();
  await expect(page.getByText('Native history fixture')).toBeVisible();
  expect(await sentMessages(page)).toEqual([]);
  const nativeRequests = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter((message) => message.startsWith('codex_native_list_threads:')));
  expect(nativeRequests).toHaveLength(1);
});

test('Codex history prefetches near the end and appends without moving the viewport', async ({ page }) => {
  await switchToCodex(page);
  await page.getByRole('button', { name: /history/i }).click();
  await expect(page.getByText('Native history fixture')).toBeVisible();
  const list = page.locator('.history-list');
  const requests = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('codex_native_list_threads_page:'))
    .map(message => JSON.parse(message.slice('codex_native_list_threads_page:'.length))));
  const deliver = (start: number, nextCursor: string | null, requestId?: string) =>
    page.evaluate(({ start, nextCursor, requestId }) => {
      window.onCodexNativeData?.(JSON.stringify({
        requestType: start ? 'codex_native_list_threads_page' : 'codex_native_list_threads',
        requestId, nextCursor,
        data: Array.from({ length: 20 }, (_, i) => ({
          id: 'thread-' + (start + i), title: 'Session ' + (start + i), messageCount: 1,
        })),
      }));
    }, { start, nextCursor, requestId });

  await deliver(0, 'next');
  await expect(page.locator('.history-count')).toHaveText('20');
  expect(await requests()).toHaveLength(0);
  await list.evaluate(node => { node.scrollTop = node.scrollHeight - node.clientHeight - 180; });
  await expect.poll(requests).toMatchObject([{ cursor: 'next' }]);
  const top = await list.evaluate(node => {
    node.scrollTop += 60;
    return node.scrollTop;
  });
  await expect(page.locator('.history-footer [role="status"]')).toBeVisible();
  await deliver(20, 'last', (await requests())[0].requestId);
  await expect(page.locator('.history-count')).toHaveText('40');
  expect(await list.evaluate(node => node.scrollTop)).toBe(top);
  expect(await requests()).toHaveLength(1);
  await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect.poll(requests).toMatchObject([{ cursor: 'next' }, { cursor: 'last' }]);
  await deliver(40, null, (await requests())[1].requestId);
  await expect(page.locator('.history-count')).toHaveText('60');
  await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
  await expect(page.getByText('Session 59', { exact: true })).toBeVisible();
  expect(await requests()).toHaveLength(2);
});

for (const [label, summary] of [['empty', ''], ['plaintext', 'Visible native reasoning summary']] as const) {
  test(`Codex native ${label} reasoning renders only readable summaries through streaming, completion and history`, async ({ page }, testInfo) => {
    await switchToCodex(page);
    const project = (text: string, authoritative = false) => projectCodexItemMessages({
      id: 'native-reasoning', type: 'reasoning', summary: text ? [text] : [], content: [],
    }, { threadId: 'native-reasoning-thread', turnId: 'native-reasoning-turn', authoritative })
      .map(raw => ({ type: raw.type, content: '', raw }));
    const initial = project('');
    await page.evaluate(messages => {
      window.setSessionId?.('native-reasoning-thread');
      window.onStreamStart?.();
      window.updateMessages?.(JSON.stringify(messages));
    }, initial);
    const title = page.locator('.thinking-title');
    const content = page.locator('.thinking-content');
    await expect(title).toHaveCount(0);
    await expect(content).toHaveCount(0);
    await expect(page.locator('.message.assistant')).toHaveCount(0);
    await expect(page.locator('.tool-status-indicator.pending')).toHaveCount(0);
    if (summary) {
      await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), project(summary));
      await expect(title).toHaveText('Thinking Process');
      await expect(content).toBeVisible();
      await expect(content).toContainText(summary);
      await expect(content).not.toContainText('No thinking content');
      await expect(page.locator('.thinking-header')).toHaveCount(1);
    }
    const complete = project(summary, true);
    await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), complete);
    if (summary) {
      await expect(title).toHaveText('Thinking');
      await expect(content).toContainText(summary);
    } else {
      await expect(title).toHaveCount(0);
      await expect(page.locator('.message.assistant')).toHaveCount(0);
    }
    await expect(page.locator('.tool-status-indicator.pending')).toHaveCount(0);
    await page.evaluate(() => window.onStreamEnd?.());
    await expect(title).toHaveCount(summary ? 1 : 0);

    await page.reload();
    await switchToCodex(page);
    await page.evaluate(messages => {
      window.setSessionId?.('native-reasoning-thread');
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'native-reasoning-page', sessionId: 'native-reasoning-thread', mode: 'replace' }));
      window.appendCodexHistoryPageBatch?.('native-reasoning-page', JSON.stringify(messages));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'native-reasoning-page', sessionId: 'native-reasoning-thread', mode: 'replace',
        source: 'native', cursor: null, hasMore: false, loadedMessageCount: messages.length }));
    }, complete);
    if (summary) {
      await expect(title).toHaveText('Thinking');
      await page.locator('.thinking-header').click();
      await expect(content).toBeVisible();
      await expect(content).toContainText(summary);
      await expect.poll(() => content.locator('.thinking-content-inner')
        .evaluate(element => element.clientHeight >= element.scrollHeight)).toBe(true);
    } else {
      await expect(title).toHaveCount(0);
      await expect(page.locator('.message.assistant')).toHaveCount(0);
    }
    await expect(page.locator('.tool-status-indicator.pending')).toHaveCount(0);
    await expect(page.locator('.messages-container')).not.toContainText('No thinking content');
    await page.screenshot({ path: `../.workflow/thinking-empty-followup-native-${label}-${testInfo.project.name}.png` });
  });
}

test('Codex reported empty reasoning leaves no cards or batch gaps in full and paged history', async ({ page }, testInfo) => {
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/codex-empty-reasoning-history.json', import.meta.url), 'utf8')) as {
    counts: { selectedItems: number; turnPlaintextItems: number };
    thread: { id: string; turns: Array<{ id: string; items: Array<Record<string, unknown>> }> };
  };
  expect(fixture.counts.turnPlaintextItems).toBe(2);
  expect(fixture.thread.turns[0].items).toHaveLength(fixture.counts.selectedItems);
  const sessionId = fixture.thread.id;
  const turnId = fixture.thread.turns[0].id;
  const project = (item: Record<string, unknown>) => projectCodexItemMessages(item, {
    threadId: sessionId, turnId, authoritative: true,
  }).map(raw => ({ type: raw.type, content: '', raw }));
  const empty = fixture.thread.turns[0].items.flatMap(project);
  expect(empty).toHaveLength(3);
  for (const message of empty) {
    expect(message.raw.message.content).toEqual([{ type: 'thinking', thinking: '', text: '', native: true, status: 'completed' }]);
  }
  // Only the empty native records come from the observed turn; surrounding receipts are public controls.
  const messages = [
    ...project({ id: 'empty-control-command-1', type: 'commandExecution', command: 'echo first',
      status: 'completed', aggregatedOutput: 'first\n', exitCode: 0 }),
    ...empty,
    ...project({ id: 'empty-control-command-2', type: 'commandExecution', command: 'echo second',
      status: 'completed', aggregatedOutput: 'second\n', exitCode: 0 }),
    ...project({ id: 'empty-control-final', type: 'agentMessage', text: 'Readable replies remain visible.' }),
  ];
  await switchToCodex(page);
  await page.evaluate(({ sessionId, messages }) => {
    window.setSessionId?.(sessionId);
    window.updateMessages?.(JSON.stringify(messages));
  }, { sessionId, messages });
  const assertVisibleControls = async () => {
    await expect(page.locator('.thinking-block')).toHaveCount(0);
    await expect(page.locator('.message.assistant')).toHaveCount(1);
    await expectCommandBatch(page, 2);
    await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(2);
    await expect(page.getByText('Readable replies remain visible.', { exact: true })).toBeVisible();
    await expect(page.locator('.messages-container')).not.toContainText('No thinking content');
  };
  await assertVisibleControls();
  await page.reload();
  await switchToCodex(page);
  await page.evaluate(({ sessionId, messages }) => {
    window.setSessionId?.(sessionId);
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'empty-current', sessionId, mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('empty-current', JSON.stringify(messages.slice(-1)));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'empty-current', sessionId, mode: 'replace',
      source: 'native', cursor: 'older-empty-records', hasMore: true, loadedMessageCount: 1 }));
  }, { sessionId, messages });
  await expect(page.getByText('Readable replies remain visible.', { exact: true })).toBeVisible();
  await page.evaluate(({ sessionId, messages }) => {
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'empty-older', sessionId, mode: 'prepend' }));
    window.appendCodexHistoryPageBatch?.('empty-older', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'empty-older', sessionId, mode: 'prepend',
      source: 'native', requestCursor: 'older-empty-records', cursor: null, hasMore: false, loadedMessageCount: messages.length }));
  }, { sessionId, messages });
  await assertVisibleControls();
  expect(await sentMessages(page)).toEqual([]);
  await page.screenshot({ path: `../.workflow/thinking-empty-followup-history-${testInfo.project.name}.png` });
});

for (const fixtureName of ['codex-reloaded-tool-batch', 'codex-interrupted-command-history']) {
  test(`Codex legacy tool batches keep one card per command across reload and history prepend: ${fixtureName}`, async ({ page }, testInfo) => {
    const fixture = JSON.parse(readFileSync(new URL(`./fixtures/${fixtureName}.json`, import.meta.url), 'utf8')) as {
      expectedToolCount: number;
      expectedFailedCount?: number;
      finalText?: string;
      messages: Array<{
        type: string;
        content: string;
        raw: {
          codexThreadId: string;
          content?: Array<{ type: string; name?: string; input?: { command?: string; cmd?: string; code?: string } }>;
        };
      }>;
    };
    const { messages, expectedToolCount } = fixture;
    const localId = 'local-tool-discovery';
    const localMessages = [
      { ...messages[1], raw: { ...messages[1].raw, uuid: localId, codexItemId: localId,
        content: [{ type: 'tool_use', id: localId, name: 'Promise.resolve',
          input: { code: 'Promise.resolve(ALL_TOOLS.filter(tool => /jetbrains/i.test(tool.name)))' } }] } },
      { ...messages[2], raw: { ...messages[2].raw, uuid: `${localId}:result`, codexItemId: `${localId}:result`,
        content: [{ type: 'tool_result', tool_use_id: localId, content: '[]', is_error: false }] } },
    ];
    messages.splice(3, 0, ...localMessages);
    const sessionId = messages[0].raw.codexThreadId;
    const commands = messages.flatMap(message => message.raw.content ?? [])
      .filter(block => block.type === 'tool_use' && block.name === 'bash')
      .map(block => block.input?.command ?? block.input?.cmd ?? '');
    await switchToCodex(page);
    const liveMessages = commands.flatMap((command, index) => projectCodexItemMessages({
      id: `live-command-${index}`, type: 'commandExecution', command, status: 'completed', exitCode: 0,
    }, { threadId: sessionId, turnId: 'live-command-labels' }).map(raw => ({ type: raw.type, content: '', raw })));
    await page.evaluate(({ sessionId, liveMessages }) => {
      window.setSessionId?.(sessionId);
      window.onStreamStart?.();
      window.updateMessages?.(JSON.stringify(liveMessages));
    }, { sessionId, liveMessages });
    await expect(page.locator('.activity-row[data-kind="command"] .activity-label')).toHaveText(commands);
    await page.evaluate(() => {
      window.onStreamEnd?.();
      window.clearMessages?.();
    });
    await page.evaluate(({ sessionId, messages }) => {
      window.setSessionId?.(sessionId);
      window.updateMessages?.(JSON.stringify(messages));
    }, { sessionId, messages });
    const assertContinuousBatch = async () => {
      await expect(page.locator('.message.assistant')).toHaveCount(1);
      await expect(page.locator('.thinking-block')).toHaveCount(0);
      await expectCommandBatch(page, expectedToolCount);
      await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(expectedToolCount);
      await expect(page.locator('.activity-row[data-kind="command"] .activity-label')).toHaveText(commands);
      await expect(page.locator('.tool-status-indicator.pending')).toHaveCount(0);
      await expect(page.locator('.activity-row.error')).toHaveCount(fixture.expectedFailedCount ?? 0);
      await expect(page.getByText('exec', { exact: true })).toHaveCount(0);
      await expect(page.locator('.messages-container')).not.toContainText('Promise.resolve');
      await expect(page.locator('.messages-container')).not.toContainText('ALL_TOOLS');
      await expect(page.getByText(fixture.finalText ?? 'Verified history grouping.', { exact: true })).toBeVisible();
    };
    await assertContinuousBatch();
    await page.reload();
    await switchToCodex(page);
    await page.evaluate(({ sessionId, messages }) => {
      window.setSessionId?.(sessionId);
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'legacy-batch-reload', sessionId, mode: 'replace' }));
      window.appendCodexHistoryPageBatch?.('legacy-batch-reload', JSON.stringify(messages));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'legacy-batch-reload', sessionId, mode: 'replace',
        source: 'legacy', fromTurn: 0, toTurn: 1, totalTurns: 1, hasMore: false, loadedMessageCount: messages.length }));
    }, { sessionId, messages });
    await assertContinuousBatch();
    await page.evaluate(({ sessionId, messages }) => {
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'legacy-batch-tail', sessionId, mode: 'replace' }));
      window.appendCodexHistoryPageBatch?.('legacy-batch-tail', JSON.stringify(messages.slice(-1)));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'legacy-batch-tail', sessionId, mode: 'replace',
        source: 'legacy', fromTurn: 1, toTurn: 1, totalTurns: 1, hasMore: true, loadedMessageCount: 1 }));
    }, { sessionId, messages });
    await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(0);
    await page.evaluate(({ sessionId, messages }) => {
      window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'legacy-batch-older', sessionId, mode: 'prepend' }));
      window.appendCodexHistoryPageBatch?.('legacy-batch-older', JSON.stringify(messages));
      window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'legacy-batch-older', sessionId, mode: 'prepend',
        source: 'legacy', fromTurn: 0, toTurn: 1, totalTurns: 1, hasMore: false, loadedMessageCount: messages.length }));
    }, { sessionId, messages });
    await assertContinuousBatch();
    expect(await sentMessages(page)).toEqual([]);
    await page.screenshot({ path: `../.workflow/${fixtureName}-${testInfo.project.name}.png` });
  });
}

test('Codex streamed reasoning survives an empty native completion from the real service trace', async ({ page }, testInfo) => {
  type NativeRawMessage = {
    type: string; uuid?: string; codexItemType?: string;
    message?: { content?: Array<{ type: string; text?: string; thinking?: string; status?: string }> };
  };
  const fixture = JSON.parse(readFileSync(process.env.CODEX_REASONING_MARKERS_FIXTURE
    ?? new URL('./fixtures/codex-live-reasoning-summary.json', import.meta.url), 'utf8')) as {
      source: string; realAccountRequests: number; request: { reasoning: { summary: string } };
      native: Array<{ method: string; threadId: string; delta?: string; summary?: unknown[]; content?: unknown[] }>;
      markers: string[];
    };
  const expectedSummary = fixture.native.find(event => event.method === 'item/reasoning/summaryTextDelta')!.delta!;
  const nativeCompletion = fixture.native.find(event => event.method === 'item/completed')!;
  expect(fixture.source).toContain('loopback-only SSE fixture');
  expect(fixture.realAccountRequests).toBe(0);
  expect(fixture.request.reasoning.summary).toBe('detailed');
  expect(nativeCompletion.summary).toEqual([]);
  expect(nativeCompletion.content).toEqual([]);
  const user = fixture.markers.filter(marker => marker.startsWith('[MESSAGE] '))
    .map(marker => JSON.parse(marker.slice('[MESSAGE] '.length)) as NativeRawMessage)
    .find(message => message.type === 'user')!;
  const prompt = user.message!.content!.map(block => block.text ?? '').join('');

  await switchToCodex(page);
  await page.evaluate(threadId => window.setSessionId?.(threadId), fixture.native[0].threadId);
  await page.locator('.input-editable').fill(prompt);
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([prompt]);
  await expect(page.locator('.waiting-indicator')).toBeVisible();

  const transcript: Array<{ type: string; content: string; raw: NativeRawMessage; timestamp: string }> = [];
  const content = page.locator('.thinking-content');
  for (const marker of fixture.markers) {
    if (marker.startsWith('[THREAD_ID] ')) {
      await page.evaluate(threadId => window.setSessionId?.(threadId), marker.slice('[THREAD_ID] '.length));
    } else if (marker === '[STREAM_START]') {
      await page.evaluate(() => window.onStreamStart?.());
    } else if (marker === '[STREAM_END]') {
      await page.evaluate(() => { window.onStreamEnd?.(); window.showLoading?.('false'); });
    } else if (marker.startsWith('[MESSAGE] ')) {
      const raw = JSON.parse(marker.slice('[MESSAGE] '.length)) as NativeRawMessage;
      if (raw.type !== 'assistant' && raw.type !== 'user') continue;
      const message = { type: raw.type, raw, timestamp: new Date().toISOString(),
        content: raw.message?.content?.filter(block => block.type === 'text').map(block => block.text ?? '').join('') ?? '' };
      // Java replaces each projected native item by its stable uuid before dispatching the transcript.
      const existing = transcript.findIndex(candidate => candidate.raw.uuid === raw.uuid);
      if (existing >= 0) transcript[existing] = message;
      else transcript.push(message);
      await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), transcript);
      if (raw.codexItemType === 'reasoning') {
        const block = raw.message?.content?.find(candidate => candidate.type === 'thinking');
        if (block?.status === 'completed') {
          await expect(page.locator('.thinking-header')).toHaveCount(1);
          await expect(page.locator('.thinking-title')).toHaveText('Thinking');
          await expect(content).toContainText(expectedSummary);
          await expect(content).not.toContainText('No thinking content');
        } else if (block?.thinking) {
          await expect(page.locator('.thinking-header')).toHaveCount(1);
          await expect(content).toContainText(expectedSummary);
        } else {
          await expect(page.locator('.thinking-header')).toHaveCount(0);
          await expect(content).toHaveCount(0);
        }
      }
    }
  }
  await expect(content).toContainText(expectedSummary);
  await expect(page.getByText('Offline fixture completed.', { exact: true })).toBeVisible();
  await expect(page.locator('.thinking-header')).toHaveCount(1);
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.stop-button')).toHaveCount(0);
  expect(await sentMessages(page)).toEqual([prompt]);
  await page.screenshot({ path: `../.workflow/thinking-followup-live-${testInfo.project.name}.png` });
});

test('loaded Codex history renders stored tool output and expandable thoughts', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId?.('thread-history-tools');
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'history-tools', sessionId: 'thread-history-tools', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('history-tools', JSON.stringify([
      { type: 'assistant', content: '', raw: { uuid: 'reason', message: { content: [{ type: 'thinking', thinking: 'Stored history reasoning' }] } } },
      { type: 'assistant', content: '', raw: { uuid: 'command', message: { content: [{ type: 'tool_use', id: 'history-command', name: 'bash',
        input: { command: 'git status', description: 'Inspect history workspace' } }] } } },
      { type: 'user', content: '', raw: { uuid: 'result', message: { content: [{ type: 'tool_result', tool_use_id: 'history-command', content: 'history-working-tree-clean' }] } } },
    ]));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'history-tools', sessionId: 'thread-history-tools', mode: 'replace', source: 'native',
      cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: 3 }));
  });
  await expect(page.locator('.thinking-header')).toBeVisible();
  await page.locator('.thinking-header').click();
  await expect(page.locator('.thinking-content')).toContainText('Stored history reasoning');
  await expect(page.locator('.activity-toggle')).toBeVisible();
  await page.locator('.activity-row[data-kind="command"] .activity-toggle').click();
  await expect(page.getByText('history-working-tree-clean')).toBeVisible();
  expect(await sentMessages(page)).toEqual([]);
});

test('Codex runtime interaction survives page recreation and message identity is explicit', async ({ page }) => {
  await switchToCodex(page);
  await page.addInitScript(() => {
    (window as InputTestWindow).__pendingCodexRuntimeEvents = [JSON.stringify({
      kind: 'interactionRequested',
      channelId: 'codex',
      threadId: 'thread-reload-e2e',
      turnId: 'turn-reload-e2e',
      interactionKey: 'approval-reload-e2e',
      dialogToken: 'approval-reload-token-e2e',
      deliverySequence: 1,
      payload: {
        method: 'item/commandExecution/requestApproval',
        params: { command: 'echo after reload', availableDecisions: ['accept', 'decline'] },
      },
    })];
  });
  await page.reload();
  await page.addStyleTag({ content: '#__vconsole { display: none !important; pointer-events: none !important; }' });
  const dialog = page.locator('.permission-dialog-v3');
  await expect(dialog).toBeVisible();
  await dialog.locator('.permission-dialog-v3-option').nth(1).click();
  await expect(dialog).toHaveCount(0);

  const editable = page.locator('.input-editable');
  await editable.fill('identity fixture');
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['identity fixture']);
  const sendPayload = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .find((message) => message.startsWith('send_message:')) ?? '');
  const parsed = JSON.parse(sendPayload.slice('send_message:'.length)) as { clientMessageId?: string };
  expect(parsed.clientMessageId).toEqual(expect.any(String));
  expect(parsed.clientMessageId).not.toEqual('');
});

test('Codex MCP patches keep their edit card from the first snapshot through history reload', async ({ page }) => {
  // Both the streaming page and the history page load the full application.
  test.setTimeout(60_000);
  await switchToCodex(page);
  const threadId = 'mcp-patch';
  const project = (status: string) => projectCodexItemMessages({
    type: 'mcpToolCall', id: 'patch', server: 'jetbrains', tool: 'apply_patch', status,
    arguments: { input: '*** Begin Patch\n*** Update File: src/main.ts\n@@\n-old line\n+new line\n*** End Patch',
      projectPath: '/proj', status: 'completed' },
    result: status === 'completed' ? { content: [{ type: 'text', text: 'Success' }] } : null,
  }, { threadId, turnId: 'turn', authoritative: status === 'completed' }).map(raw => ({ type: raw.type, raw }));
  await page.evaluate(({ messages, threadId }) => {
    window.setSessionId?.(threadId);
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify(messages));
  }, { threadId, messages: project('inProgress') });
  const card = page.locator('.file-changes-tool-block .edit-file-card');
  const refreshedPaths = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('refresh_file:'))
    .map(message => JSON.parse(message.slice('refresh_file:'.length)).filePath));
  await expect(card.locator('.tool-status-indicator.pending')).toBeVisible();
  expect(await refreshedPaths()).toEqual([]);
  const messages = project('completed');
  await page.evaluate(messages => {
    window.updateMessageTail?.(JSON.stringify(messages), 0);
    window.onStreamEnd?.();
  }, messages);
  const checkEdit = async () => {
    await expect(card.locator('.tool-status-indicator.completed')).toHaveCount(1);
    await expect(card.locator('.clickable-file')).toHaveText('main.ts');
    await expect(card.locator('.edit-stats')).toHaveText('+1-1');
    await card.locator('.edit-line-toggle').click();
    await expect(card.locator('.edit-preview')).toContainText('old line');
    await expect(card.locator('.edit-preview')).toContainText('new line');
    await expect(page.locator('.messages-container .inline-tool')).toHaveCount(0);
  };
  await checkEdit();
  await expect.poll(refreshedPaths).toEqual(['/proj/src/main.ts']);
  await page.reload();
  await switchToCodex(page);
  await page.evaluate(({ messages, threadId }) => {
    window.setSessionId?.(threadId);
    const page = { pageId: 'edits', sessionId: threadId, mode: 'replace' };
    window.beginCodexHistoryPage?.(JSON.stringify(page));
    window.appendCodexHistoryPageBatch?.(page.pageId, JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ ...page, source: 'native', cursor: null, hasMore: false,
      fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, { threadId, messages });
  await checkEdit();
  await page.locator('.status-panel-tab').last().click();
  await expect(page.locator('.file-change-item')).toHaveCount(1);
  await expect(page.locator('.file-change-item')).toContainText('main.ts');
});

test('Codex distinguishes previews and failed retries from applied MCP edits', async ({ page }) => {
  await switchToCodex(page);
  const messages = ['failed', 'applied', 'preview'].flatMap(id => projectCodexItemMessages({
    type: 'mcpToolCall', id, server: 'jetbrains', tool: 'apply_patch', status: 'completed',
    arguments: { projectPath: '/proj', dryRun: id === 'preview',
      input: '*** Begin Patch\n*** Update File: demo.txt\n@@\n-old\n+' + id + '\n*** End Patch' },
    result: { isError: id === 'failed', content: [{ type: 'text', text: id }] },
  }, { threadId: 'retry', turnId: 'turn', authoritative: true }).map(raw => ({ type: raw.type, raw })));
  await page.evaluate(messages => {
    window.setSessionId?.('retry');
    window.updateMessages?.(JSON.stringify(messages));
  }, messages);
  await expect(page.locator('.edit-group-header .edit-stats')).toHaveText('+1-1');
  await expect(page.locator('.edit-line .edit-stats')).toHaveText('+1-1');
  await expect(page.locator('.inline-tool .task-header')).toContainText('Preview only');
  await page.locator('.status-panel-tab').last().click();
  await expect(page.locator('.file-change-item')).toHaveCount(1);
  await expect(page.locator('.file-change-item')).toContainText('demo.txt');
  expect(await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('refresh_file:')))).toHaveLength(1);
});

test('Codex generic history shows typed native results and the actual wrapper error', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="80" height="50"><rect width="80" height="50" fill="#4770c4"/></svg>')}`;
    const messages = [
      { type: 'assistant', raw: { uuid: 'typed-call', message: { content: [
        { type: 'tool_use', id: 'typed', name: 'fixture.inspect', input: {} }] } } },
      { type: 'user', raw: { uuid: 'typed-result', message: { content: [
        { type: 'tool_result', tool_use_id: 'typed', content: [{ type: 'text', text: 'Native typed tool result' },
          { type: 'image', source: { type: 'url', url: image } }] }] } } },
      { type: 'assistant', raw: { uuid: 'preview', content: [
        { type: 'tool_use', id: 'preview', name: 'apply_patch', input: { status: 'unknown',
          patch: '*** Begin Patch\n*** Add File: preview.ts\n+const preview = true;\n*** End Patch' } }] } },
      { type: 'assistant', raw: { uuid: 'wrapper-call', message: { content: [
        { type: 'tool_use', id: 'wrapper', name: 'exec', input: { patch: 'await tools.apply_patch(patch); await tools.custom_lookup({})' } }] } } },
      { type: 'user', raw: { uuid: 'wrapper-result', message: { content: [
        { type: 'tool_result', tool_use_id: 'wrapper', is_error: true,
          content: 'Script failed\napply_patch verification failed: actual historical error' }] } } },
    ];
    window.setSessionId?.('thread-typed-results');
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'typed-results', sessionId: 'thread-typed-results', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('typed-results', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'typed-results', sessionId: 'thread-typed-results', mode: 'replace',
      source: 'native', cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  });
  const typed = page.locator('.task-container').filter({ hasText: 'fixture.inspect' });
  await typed.locator('.task-header').click();
  await expect(typed).toContainText('Native typed tool result');
  await expect(typed.locator('img')).toBeVisible();
  await expect(typed.locator('.tool-status-indicator.completed')).toHaveCount(1);
  const preview = page.locator('.file-changes-tool-block');
  await expect(preview.locator('.clickable-file')).toHaveText('preview.ts');
  await expect(preview.locator('.tool-status-indicator.unknown')).toHaveCount(1);
  await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(0);
  const wrapper = page.locator('.task-container').filter({ has: page.getByText('exec', { exact: true }) });
  await expect(wrapper.locator('.tool-status-indicator.error')).toHaveCount(1);
  await wrapper.locator('.task-header').click();
  await expect(wrapper.locator('.task-details')).toContainText('tools.apply_patch');
  await expect(wrapper.locator('.task-details')).toContainText('actual historical error');
  expect(await sentMessages(page)).toEqual([]);
});

test('Codex user bubbles share Claude theme colors and geometry', async ({ page }) => {
  const loadUser = async () => {
    await page.evaluate(() => {
      window.setSessionId?.('theme-session');
      window.updateMessages?.(JSON.stringify([{ type: 'user', content: 'Theme example',
        raw: { uuid: 'theme-user', message: { content: [{ type: 'text', text: 'Theme example' }] } } }]));
    });
    await expect(page.locator('.message.user .message-content')).toBeVisible();
  };
  const readStyle = () => page.locator('.message.user .message-content').evaluate(node => {
    const style = getComputedStyle(node);
    return { background: style.backgroundColor, color: style.color, radius: style.borderRadius, padding: style.padding };
  });
  await loadUser();
  const claude: Record<string, unknown> = {};
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    claude[theme] = await readStyle();
  }
  await switchToCodex(page);
  await loadUser();
  for (const theme of ['dark', 'light']) {
    await page.evaluate(theme => document.documentElement.setAttribute('data-theme', theme), theme);
    expect(await readStyle()).toEqual(claude[theme]);
  }
});

test('Codex final snapshots retain complete text, hide polling surfaces and show native titles', async ({ page }, testInfo) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId?.('final-snapshot-thread');
    window.onStreamStart?.();
    const raw = { uuid: 'final', codexThreadId: 'final-snapshot-thread', codexTurnId: 'turn', codexItemId: 'final', codexSnapshot: true,
      message: { content: [{ type: 'text', text: '修' }] } };
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: '修', raw }]));
  });
  await expect(page.locator('.message.assistant')).toContainText('修');
  await page.evaluate(() => {
    const metadata = { codexThreadId: 'final-snapshot-thread', codexTurnId: 'turn', codexSnapshot: true };
    window.updateMessages?.(JSON.stringify([
      { type: 'assistant', content: 'Tool: exec', raw: { ...metadata, uuid: 'poll', codexItemId: 'poll', message: { content: [
        { type: 'tool_use', id: 'poll', name: 'exec', input: { patch: 'text(await tools.write_stdin({session_id:1,chars:""}));' } } ] } } },
      { type: 'assistant', content: '修复完成，正文已完整保留。', raw: { ...metadata, uuid: 'final', codexItemId: 'final', codexAuthoritative: true,
        message: { content: [{ type: 'text', text: '修复完成，正文已完整保留。' }] } } },
    ]));
    window.onStreamEnd?.();
    window.onCodexRuntimeEvent?.(JSON.stringify({ kind: 'threadNameUpdated', threadId: 'final-snapshot-thread',
      payload: { threadName: '修复消息展示' } }));
  });
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await expect(page.locator('.message.assistant')).toContainText('修复完成，正文已完整保留。');
  await expect(page.locator('.task-container')).toHaveCount(0);
  await expect(page.locator('.session-title')).toContainText('修复消息展示');
  await page.screenshot({ path: `../.workflow/codex-final-snapshot-${testInfo.project.name}.png` });
});

test('Codex web search finishes live and in reloaded mixed history without an exec card', async ({ page }, testInfo) => {
  await switchToCodex(page);
  const metadata = { codexThreadId: 'web-thread', codexTurnId: 'web-turn', codexSnapshot: true };
  const message = (type: string, id: string, block: object) => ({ type, content: '',
    raw: { ...metadata, uuid: id, codexItemId: id, content: [block] } });
  const portable = [
    message('assistant', 'web', { type: 'tool_use', id: 'web', name: 'webSearch', input: { query: 'fixture web page',
      action: { type: 'openPage', url: 'https://example.com' } } }),
    message('user', 'web:result', { type: 'tool_result', tool_use_id: 'web', content: 'Complete web result body', is_error: false }),
    message('assistant', 'cmd', { type: 'tool_use', id: 'cmd', name: 'bash', input: { command: 'npm test' } }),
    message('user', 'cmd:result', { type: 'tool_result', tool_use_id: 'cmd', content: 'command passed', is_error: false }),
  ];
  const fixturePath = process.env.CODEX_WEB_WRAPPER_FIXTURE;
  const messages = fixturePath ? JSON.parse(readFileSync(fixturePath, 'utf8')) : portable;
  const threadId = messages[0].raw.codexThreadId;
  await page.evaluate(({ messages, threadId }) => {
    window.setSessionId?.(threadId);
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify(messages.filter((message: { type: string }) => message.type === 'assistant')));
  }, { messages, threadId });
  await expect(page.locator('.activity-row[data-kind="search"].pending')).toHaveCount(1);
  await page.evaluate((messages) => {
    window.updateMessages?.(JSON.stringify(messages));
    window.onStreamEnd?.();
  }, messages);
  const verify = async () => {
    const webCard = page.locator('.activity-row[data-kind="search"]');
    await expect(webCard).toHaveCount(1);
    await expect(webCard).toHaveClass(/completed/);
    await expect(page.locator('.activity-row.pending')).toHaveCount(0);
    await expect(page.locator('.tool-title-text').filter({ hasText: /^exec$/ })).toHaveCount(0);
    await expect(page.locator('.messages-container')).not.toContainText('tools.web__run');
    const details = webCard.locator('.activity-toggle');
    if ((await details.getAttribute('aria-expanded')) !== 'true') {
      await details.click();
    }
    await expect(details).toHaveAttribute('aria-expanded', 'true');
    await expect(webCard).toContainText(fixturePath ? 'JaCoCo' : 'Complete web result body');
    await expect(webCard.locator('.activity-detail pre').last()).toBeVisible();
  };
  await verify();
  await page.evaluate(({ messages, threadId }) => {
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'web-reload', sessionId: threadId, mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('web-reload', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'web-reload', sessionId: threadId, mode: 'replace', source: 'legacy',
      cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, { messages, threadId });
  await verify();
  expect(await sentMessages(page)).toEqual([]);
  await page.screenshot({ path: `../.workflow/codex-web-search-${fixturePath ? 'real' : 'portable'}-${testInfo.project.name}.png`, animations: 'disabled' });
});

test('Copy Link Address restores spaces and Chinese characters in a local report path', async ({ page }) => {
  await page.evaluate(() => {
    window.updateMessages?.(JSON.stringify([{
      type: 'assistant', content: '[查看交互式实测曲线](</Users/demo/CCGUI 项目/build/reports/index.html>)',
    }]));
  });
  const link = page.getByRole('link', { name: '查看交互式实测曲线' });
  await link.click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Copy Link Address' }).click();
  const writes = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('write_clipboard:')));
  expect(writes).toEqual(['write_clipboard:/Users/demo/CCGUI 项目/build/reports/index.html']);
});

test('Codex startup errors end waiting and descriptive package links reach file navigation', async ({ page }, testInfo) => {
  await switchToCodex(page);
  // Provider switching awaits Java's fresh-session bootstrap before accepting its callbacks.
  await page.evaluate(() => window.historyLoadComplete?.());
  await page.locator('.input-editable').fill('check the stream');
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['check the stream']);
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await page.evaluate(() => {
    window.onStreamEnd?.();
    window.showLoading?.('false');
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'previous submission', raw: { clientMessageId: 'previous-client' } },
      { type: 'error', content: 'previous startup failure' },
    ]));
  });
  await expect(page.getByText('previous startup failure', { exact: true })).toBeVisible();
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.find(message => message.startsWith('send_message:'))!;
    const { clientMessageId } = JSON.parse(sent.slice('send_message:'.length));
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'check the stream', raw: { clientMessageId } },
      { type: 'error', content: 'thread fixture already has an active writer' },
    ]));
  });
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.getByText('Codex thread is busy', { exact: true })).toHaveCount(0);
  await expect(page.getByText('Codex conversation is in use', { exact: true })).toBeVisible();
  await expect(page.getByText('thread fixture already has an active writer', { exact: true })).toHaveCount(1);
  await expect(page.getByText(/stops the previous turn automatically/)).toHaveCount(0);
  await page.evaluate(() => {
    window.updateMessages?.(JSON.stringify([{ type: 'assistant',
      content: '[下载新版插件包](<E:/project/idea-claude-code-gui/build/distributions/new plugin.zip>)' }]));
  });
  await page.getByRole('link', { name: '下载新版插件包', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as InputTestWindow).__bridgeMessages.filter((message) => message.startsWith('open_file:'))))
    .toEqual(['open_file:E:/project/idea-claude-code-gui/build/distributions/new plugin.zip']);
  expect(await sentMessages(page)).toEqual(['check the stream']);
  await page.screenshot({ path: `../.workflow/codex-startup-file-link-${testInfo.project.name}.png` });
});

test('Codex startup writer failure ends waiting after the restored transcript commits', async ({ page }, testInfo) => {
  await switchToCodex(page);
  const editable = page.locator('.input-editable');
  await editable.fill('continue the restored conversation');
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['continue the restored conversation']);
  await expect(page.locator('.waiting-indicator')).toBeVisible();

  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.find(message => message.startsWith('send_message:'))!;
    const { clientMessageId } = JSON.parse(sent.slice('send_message:'.length));
    // Java can finish a rejected send while the restored transcript is still guarded.
    window.onStreamEnd?.();
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'continue the restored conversation', raw: { clientMessageId } },
      { type: 'error', content: 'thread restored-writer-thread already has an active writer' },
    ]));
    window.showLoading?.('false');
    window.historyLoadComplete?.();
  });

  await expect(page.getByText('thread restored-writer-thread already has an active writer', { exact: true })).toHaveCount(1);
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.stop-button')).toHaveCount(0);
  await page.screenshot({ path: `../.workflow/writer-waiting-followup-restored-${testInfo.project.name}.png` });
  await editable.fill('explicitly try the next message');
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([
    'continue the restored conversation', 'explicitly try the next message',
  ]);
});

test('Codex delayed owned full writer error ends waiting after startup immunity expires', async ({ page }, testInfo) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.setSessionId?.('review11-full-error-thread');
    window.historyLoadComplete?.();
  });
  const editable = page.locator('.input-editable');
  await editable.fill('first delayed writer attempt');
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['first delayed writer attempt']);
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await page.clock.install();
  await page.evaluate(() => {
    // A startup failure has no stream start; its early loading reset is guarded.
    window.onStreamEnd?.();
    window.showLoading?.('false');
  });
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await page.clock.fastForward(8001);
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('send_message:')).at(-1)!;
    const { clientMessageId } = JSON.parse(sent.slice('send_message:'.length));
    // Match the Java full-snapshot transport; the observed large frame can arrive late.
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'first delayed writer attempt', raw: { clientMessageId } },
      { type: 'error', content: 'thread review11-full-error-thread already has an active writer', raw: { clientMessageId } },
    ]), 4);
  });
  await expect(page.getByText('thread review11-full-error-thread already has an active writer', { exact: true })).toHaveCount(1);
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.stop-button')).toHaveCount(0);
  await page.screenshot({ path: `../.workflow/review11-error-e2e-full-${testInfo.project.name}.png` });

  await editable.fill('explicitly retry after delayed error');
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual([
    'first delayed writer attempt', 'explicitly retry after delayed error',
  ]);
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await page.evaluate(() => {
    const attempts = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('send_message:'))
      .map(message => JSON.parse(message.slice('send_message:'.length)));
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: attempts[1].text, raw: { clientMessageId: attempts[1].clientMessageId } },
      { type: 'error', content: 'late previous writer error', raw: { clientMessageId: attempts[0].clientMessageId } },
    ]), 5);
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: attempts[1].text, raw: { clientMessageId: attempts[1].clientMessageId } },
      { type: 'error', content: 'obsolete sequence writer error', raw: { clientMessageId: attempts[1].clientMessageId } },
    ]), 3);
    window.showLoading?.('false');
  });
  await expect(page.locator('.waiting-indicator')).toBeVisible();
  await expect(page.getByText('obsolete sequence writer error', { exact: true })).toHaveCount(0);
  await expect.poll(() => sentMessages(page)).toEqual([
    'first delayed writer attempt', 'explicitly retry after delayed error',
  ]);
  await page.evaluate(() => {
    const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('send_message:')).at(-1)!;
    const { clientMessageId } = JSON.parse(sent.slice('send_message:'.length));
    window.updateMessages?.(JSON.stringify([
      { type: 'error', content: 'second attempt explicitly rejected', raw: { clientMessageId } },
    ]), 6);
  });
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  await expect(page.locator('.stop-button')).toHaveCount(0);
});

for (const errorTransport of ['user-and-error', 'error-only'] as const) {
  test(`Codex owned ${errorTransport} tail writer error retires only its submitted message`, async ({ page }, testInfo) => {
    await switchToCodex(page);
    await page.evaluate(() => {
      window.setSessionId?.('review11-tail-error-thread');
      window.historyLoadComplete?.();
      window.updateMessages?.(JSON.stringify([
        { type: 'user', content: 'previous completed task', raw: { clientMessageId: 'previous-submission' } },
      ]), 1);
    });
    const editable = page.locator('.input-editable');
    await editable.fill('first tail writer attempt');
    await editable.press('Enter');
    await expect.poll(() => sentMessages(page)).toEqual(['first tail writer attempt']);
    await expect(page.locator('.waiting-indicator')).toBeVisible();
    await page.evaluate((transport) => {
      const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('send_message:')).at(-1)!;
      const { clientMessageId } = JSON.parse(sent.slice('send_message:'.length));
      const previousUser = { type: 'user', content: 'previous completed task', raw: { clientMessageId: 'previous-submission' } };
      const currentUser = { type: 'user', content: 'first tail writer attempt', raw: { clientMessageId } };
      if (transport === 'error-only') window.updateMessages?.(JSON.stringify([previousUser, currentUser]), 2);
      window.onStreamEnd?.();
      window.showLoading?.('false');
      const error = { type: 'error', content: 'thread review11-tail-error-thread already has an active writer', raw: { clientMessageId } };
      window.updateMessageTail?.(JSON.stringify(transport === 'error-only' ? [error] : [currentUser, error]),
        transport === 'error-only' ? 2 : 1, 3);
    }, errorTransport);
    await expect(page.getByText('thread review11-tail-error-thread already has an active writer', { exact: true })).toHaveCount(1);
    await expect(page.locator('.waiting-indicator')).toHaveCount(0);
    await expect(page.locator('.stop-button')).toHaveCount(0);
    await page.screenshot({ path: `../.workflow/review11-error-e2e-${errorTransport}-${testInfo.project.name}.png` });

    await editable.fill('explicitly retry after tail error');
    await editable.press('Enter');
    await expect.poll(() => sentMessages(page)).toEqual([
      'first tail writer attempt', 'explicitly retry after tail error',
    ]);
    await page.evaluate(() => {
      const attempts = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('send_message:'))
        .map(message => JSON.parse(message.slice('send_message:'.length)));
      window.updateMessages?.(JSON.stringify([
        { type: 'user', content: 'previous completed task', raw: { clientMessageId: 'previous-submission' } },
        { type: 'user', content: attempts[0].text, raw: { clientMessageId: attempts[0].clientMessageId } },
        { type: 'user', content: attempts[1].text, raw: { clientMessageId: attempts[1].clientMessageId } },
      ]), 4);
      // The newer user in the accepted prefix cannot assign it an older tagged error.
      window.updateMessageTail?.(JSON.stringify([
        { type: 'error', content: 'late previous tail writer error', raw: { clientMessageId: attempts[0].clientMessageId } },
      ]), 3, 5);
      window.updateMessageTail?.(JSON.stringify([
        { type: 'error', content: 'obsolete sequence tail error', raw: { clientMessageId: attempts[1].clientMessageId } },
      ]), 3, 3);
      window.showLoading?.('false');
    });
    await expect(page.locator('.waiting-indicator')).toBeVisible();
    await expect(page.getByText('obsolete sequence tail error', { exact: true })).toHaveCount(0);
    expect(await sentMessages(page)).toEqual(['first tail writer attempt', 'explicitly retry after tail error']);
    await page.evaluate(() => {
      const sent = (window as InputTestWindow).__bridgeMessages.filter(message => message.startsWith('send_message:')).at(-1)!;
      const { clientMessageId } = JSON.parse(sent.slice('send_message:'.length));
      window.updateMessageTail?.(JSON.stringify([
        { type: 'error', content: 'second tail attempt explicitly rejected', raw: { clientMessageId } },
      ]), 3, 6);
    });
    await expect(page.locator('.waiting-indicator')).toHaveCount(0);
    await expect(page.locator('.stop-button')).toHaveCount(0);
  });
}

test('Codex dispatch refusal keeps the submission editable and allows the next send', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    window.historyLoadComplete?.();
    const bridge = window as InputTestWindow;
    const previous = bridge.sendToJava;
    let refuseOnce = true;
    bridge.sendToJava = message => {
      if (refuseOnce && message.startsWith('send_message:')) {
        refuseOnce = false;
        throw new Error('fixture dispatch failure');
      }
      previous?.(message);
    };
  });
  const input = page.locator('.input-editable');
  await input.fill('keep this failed submission');
  await input.press('Enter');
  await expect(page.getByText('Bridge is not available right now', { exact: true })).toBeVisible();
  // Refused work stays editable in the queue and has no sent bubble.
  const failed = page.locator('.message-queue-item').filter({ hasText: 'keep this failed submission' });
  await expect(failed).toHaveCount(1);
  await expect(failed.locator('.message-queue-edit')).toBeVisible();
  await expect(page.locator('.message.user').filter({ hasText: 'keep this failed submission' })).toHaveCount(0);
  await expect(page.locator('.waiting-indicator')).toHaveCount(0);
  expect(await sentMessages(page)).toEqual([]);
  await input.fill('explicit next submission');
  await input.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['explicit next submission']);
});

test('Codex mixed wrappers share edit and command batches without exec or polling surfaces', async ({ page }, testInfo) => {
  await switchToCodex(page);
  const metadata = { codexThreadId: 'mixed-thread', codexTurnId: 'mixed-turn' };
  const message = (type: string, id: string, block: object) => ({ type, content: type === 'user' ? '[tool_result]' : '',
    raw: { ...metadata, uuid: id, codexItemId: id, content: [block] } });
  // Local audits can exercise the exact Java projection without checking private session text into the repository.
  const fixturePath = process.env.CODEX_MIXED_WRAPPER_FIXTURE;
  const messages = fixturePath ? JSON.parse(readFileSync(fixturePath, 'utf8')) : [
    message('assistant', 'edit', { type: 'tool_use', id: 'edit', name: 'file_change', input: { status: 'completed',
      changes: [1, 2, 3, 4].map(index => ({ path: `src/fixture-${index}.ts`, kind: { type: 'add' }, diff: '+created\n' })) } }),
    message('user', 'edit:result', { type: 'tool_result', tool_use_id: 'edit', content: '' }),
    ...[1, 2, 3, 4].flatMap(index => [
      message('assistant', `command-${index}`, { type: 'tool_use', id: `command-${index}`, name: 'bash',
        input: { command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "echo ${index}"` } }),
      message('user', `command-${index}:result`, { type: 'tool_result', tool_use_id: `command-${index}`, content: `done ${index}` }),
    ]),
  ];
  const threadId = messages[0].raw.codexThreadId;
  await page.evaluate(({ messages, threadId }) => {
    window.setSessionId?.(threadId);
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify(messages));
    window.onStreamEnd?.();
  }, { messages, threadId });
  const verifyCards = async (alreadyOpened = false) => {
    await expect(page.getByText('Batch Edit Files', { exact: true })).toBeVisible();
    const editSummary = page.locator('.edit-group-header');
    await expect(editSummary).toHaveAttribute('aria-expanded', String(alreadyOpened));
    if (!alreadyOpened) await editSummary.click();
    await expect(page.locator('.file-list-item')).toHaveCount(4);
    await expectCommandBatch(page, 4);
    await expect(page.locator('.message.assistant')).toHaveCount(1);
    await expect(page.locator('.task-container, .inline-activity')).toHaveCount(2);
    await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(4);
    await expect(page.locator('.tool-status-indicator.pending')).toHaveCount(0);
    await expect(page.locator('.messages-container')).not.toContainText('tools.apply_patch');
    await expect(page.locator('.messages-container')).not.toContainText('tools.write_stdin');
    for (const row of await page.locator('.activity-label').all()) await expect(row).not.toContainText('pwsh');
  };
  await verifyCards();
  await page.evaluate(({ messages, threadId }) => {
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'mixed', sessionId: threadId, mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('mixed', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'mixed', sessionId: threadId, mode: 'replace', source: 'legacy',
      cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, { messages, threadId });
  await verifyCards(true);
  expect(await sentMessages(page)).toEqual([]);
  await page.screenshot({ path: `../.workflow/codex-mixed-wrapper-${testInfo.project.name}.png` });
});

test('Codex native commands share one batch and one message surface live and after reload', async ({ page }, testInfo) => {
  await switchToCodex(page);
  const messages = await page.evaluate(() => {
    const metadata = { codexThreadId: 'command-thread', codexTurnId: 'command-turn' };
    const messages = [
      { type: 'assistant', content: 'Inspecting the workspace', raw: { ...metadata, uuid: 'intro',
        message: { content: [{ type: 'text', text: 'Inspecting the workspace' }] } } },
      ...['first', 'second', 'third'].flatMap(id => [
        { type: 'assistant', content: 'Tool: bash', raw: { ...metadata, uuid: id, codexItemId: id,
          message: { content: [{ type: 'tool_use', id, name: 'bash', input: { command: `"C:\\Program Files\\PowerShell\\7\\pwsh.exe" -Command "echo ${id}"` } }] } } },
        { type: 'user', content: '[tool_result]', raw: { ...metadata, uuid: `${id}:result`,
          message: { content: [{ type: 'tool_result', tool_use_id: id, content: `output ${id}` }] } } },
      ]),
      { type: 'assistant', content: 'Inspection complete', raw: { ...metadata, uuid: 'outro',
        message: { content: [{ type: 'text', text: 'Inspection complete' }] } } },
    ];
    window.setSessionId?.('command-thread');
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify(messages));
    return messages;
  });
  await expectCommandBatch(page, 3);
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await expect(page.locator('.activity-summary')).toHaveCount(1);
  await expect(page.locator('.messages-container')).toContainText('Inspecting the workspace');
  await expect(page.locator('.messages-container')).toContainText('Inspection complete');
  await page.evaluate(() => window.onStreamEnd?.());
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await page.evaluate((messages) => {
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'commands', sessionId: 'command-thread', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('commands', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'commands', sessionId: 'command-thread', mode: 'replace', source: 'native',
      cursor: null, hasMore: false, fromTurn: 0, toTurn: 1, totalTurns: 1, loadedMessageCount: messages.length }));
  }, messages);
  await expectCommandBatch(page, 3);
  await expect(page.locator('.message.assistant')).toHaveCount(1);
  await expect(page.locator('.activity-row[data-kind="command"]')).toHaveCount(3);
  for (const row of await page.locator('.activity-label').all()) await expect(row).not.toContainText('pwsh');
  await page.screenshot({ path: `../.workflow/codex-command-batch-${testInfo.project.name}.png` });
});

test('Codex session edits include older pages, remember undo and reopen for new edits; image views complete', async ({ page }, testInfo) => {
  await switchToCodex(page);
  const load = async () => page.evaluate(() => {
    const sessionId = 'whole-edits-session';
    const allEdits = Array.from({ length: 40 }, (_, index) => ({ type: 'assistant', codexThreadId: sessionId,
      codexTurnId: `turn-${index}`, uuid: `edit-${index}`, message: { content: [{ type: 'tool_use', id: `edit-${index}`,
        // Native adds carry literal file contents, including a leading plus or missing final newline.
        name: 'file_change', input: { status: 'completed', changes: [{ path: `src/file-${index}.ts`, kind: 'add',
          diff: index === 2 ? '+created' : 'created\n' }] } }] } }));
    const bridge = window as InputTestWindow;
    const previous = bridge.sendToJava;
    bridge.sendToJava = message => {
      previous?.(message);
      if (message.startsWith('codex_native_read_thread:')) {
        const request = JSON.parse(message.slice('codex_native_read_thread:'.length));
        setTimeout(() => bridge.onCodexNativeData?.(JSON.stringify({ requestType: 'codex_native_read_thread', requestId: request.requestId,
          thread: { id: sessionId }, fileChangeMessages: allEdits })), 0);
      }
    };
    const messages = [
      { type: 'assistant', raw: allEdits[39] },
      { type: 'assistant', raw: { uuid: 'legacy-edit-use', codexThreadId: sessionId, codexTurnId: 'turn-39',
        message: { content: [{ type: 'tool_use', id: 'legacy-edit', name: 'Edit',
          input: { file_path: 'src/legacy.ts', old_string: 'before', new_string: 'after' } }] } } },
      { type: 'user', raw: { uuid: 'legacy-edit-result', codexThreadId: sessionId, codexTurnId: 'turn-39',
        message: { content: [{ type: 'tool_result', tool_use_id: 'legacy-edit', content: 'Success', is_error: false }] } } },
      { type: 'assistant', raw: { uuid: 'image-use', codexThreadId: sessionId, codexTurnId: 'turn-39',
        message: { content: [{ type: 'tool_use', id: 'image', name: 'imageView', input: { path: 'src/preview.png' } }] } } },
      { type: 'user', raw: { uuid: 'image-result', codexThreadId: sessionId, codexTurnId: 'turn-39',
        message: { content: [{ type: 'tool_result', tool_use_id: 'image', content: '', is_error: false }] } } },
    ];
    window.setSessionId?.(sessionId);
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'edits', sessionId, mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('edits', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'edits', sessionId, mode: 'replace', source: 'native',
      hasMore: true, fromTurn: 39, toTurn: 40, totalTurns: 40, loadedMessageCount: messages.length }));
  });
  await load();
  await expect(page.locator('.activity-row[data-kind="image"]')).toHaveCount(1);
  await expect(page.locator('.activity-row[data-kind="image"].completed')).toHaveCount(1);
  await expect(page.locator('.activity-row[data-kind="image"].pending')).toHaveCount(0);
  await page.locator('.status-panel-tab').last().click();
  await expect(page.locator('.file-change-item')).toHaveCount(41);
  await expect(page.locator('.file-change-item').filter({ hasText: 'legacy.ts' })).toHaveCount(1);
  const firstFile = page.locator('.file-change-item').filter({ hasText: 'file-0.ts' });
  await expect(firstFile).toHaveCount(1);
  await firstFile.locator('.undo-btn').click();
  await page.locator('.undo-confirm-dialog .confirm-btn').click();
  const secondFile = page.locator('.file-change-item').filter({ hasText: 'file-2.ts' });
  await secondFile.locator('.undo-btn').click();
  await page.locator('.undo-confirm-dialog .confirm-btn').click();
  await expect(firstFile.locator('.undo-btn')).toBeDisabled();
  await expect(secondFile.locator('.undo-btn')).toBeDisabled();
  const undos = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('undo_file_changes:'))
    .map(message => JSON.parse(message.slice('undo_file_changes:'.length)).operations[0]));
  expect(undos).toMatchObject([
    { fileChangeKind: 'add', toolUseId: 'edit-0', newString: 'created\n' },
    { fileChangeKind: 'add', toolUseId: 'edit-2', newString: '+created' },
  ]);
  await page.evaluate(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: 'src/file-0.ts' })));
  await expect(page.locator('.file-change-item')).toHaveCount(40);
  await expect(secondFile.locator('.undo-btn')).toBeDisabled();
  await page.evaluate(() => window.onUndoFileResult?.(JSON.stringify({ success: true, filePath: 'src/file-2.ts' })));
  await expect(page.locator('.file-change-item')).toHaveCount(39);
  await page.reload();
  await switchToCodex(page);
  await page.addStyleTag({ content: '#__vconsole { display: none !important; }' });
  await load();
  await page.locator('.status-panel-tab').last().click();
  await expect(page.locator('.file-change-item')).toHaveCount(39);
  await expect(page.locator('.file-change-item').filter({ hasText: 'file-0.ts' })).toHaveCount(0);
  await expect(page.locator('.file-change-item').filter({ hasText: 'file-2.ts' })).toHaveCount(0);
  await page.locator('.file-changes-actions-bar button').last().click();
  await expect(page.locator('.file-change-item')).toHaveCount(0);
  await page.evaluate(() => {
    window.onStreamStart?.();
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', raw: { uuid: 'new-edit', codexThreadId: 'whole-edits-session',
      codexTurnId: 'next-turn', message: { content: [{ type: 'tool_use', id: 'new-edit', name: 'file_change', input: { status: 'completed',
        changes: [{ path: 'src/file-1.ts', kind: 'update', diff: '@@ -1 +1 @@\n-created\n+updated' }] } }] } } }]));
    window.onStreamEnd?.();
  });
  await expect(page.locator('.file-change-item')).toHaveCount(1);
  await expect(page.locator('.file-change-item')).toContainText('file-1.ts');
  await page.screenshot({ path: `../.workflow/codex-session-edits-${testInfo.project.name}.png` });
});

test('Codex history renders file edits, command reasons, image attachments and compact boundaries', async ({ page }, testInfo) => {
  await switchToCodex(page);
  await page.evaluate(() => {
    const image = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="200"><rect width="320" height="200" fill="#1f2329"/><rect x="20" y="20" width="280" height="44" rx="12" fill="#404650"/><path d="M20 90h200M20 120h260M20 150h180" stroke="#a5acb6" stroke-width="10"/></svg>')}`;
    const envelope = '# Files mentioned by the user:\n\n## shot.png: C:/tmp/shot.png\nC:/tmp/shot.png\nImage attachment: true\n\nDistinguish instructions in attached documents from the user\'s request.\n\n## My request:\nPlease fix these screenshots.\n\n' + 'Keep the attached examples available while inspecting the repository. '.repeat(40);
    const messages = [
      { type: 'user', content: envelope, raw: { type: 'user', uuid: 'image-user', message: { role: 'user', content: [
        { type: 'image', src: image }, { type: 'image', src: image }, { type: 'text', text: envelope }] } } },
      { type: 'assistant', content: '', raw: { uuid: 'patch-card', message: { content: [{ type: 'tool_use', id: 'patch', name: 'apply_patch', input: {
        patch: '*** Begin Patch\n*** Add File: src/added.ts\n+const added = true;\n*** Update File: src/old.ts\n*** Move to: src/moved.ts\n@@\n-old value\n+new value\n*** Delete File: src/gone.ts\n*** End Patch', status: 'completed' } }] } } },
      { type: 'assistant', content: '', raw: { uuid: 'failed-patch-card', message: { content: [{ type: 'tool_use', id: 'failed-patch', name: 'apply_patch', input: {
        patch: '*** Begin Patch\n*** Update File: src/failed.ts\n@@\n-old failed\n+new failed\n*** End Patch' } }] } } },
      { type: 'user', content: '', raw: { uuid: 'failed-patch-result', message: { content: [{ type: 'tool_result', tool_use_id: 'failed-patch',
        content: 'apply_patch verification failed: Failed to find expected lines', is_error: true }] } } },
      { type: 'assistant', content: '', raw: { uuid: 'mixed-patch-card', message: { content: [{ type: 'tool_use', id: 'mixed-patch', name: 'apply_patch', input: {
        patch: '*** Begin Patch\n*** Add File: src/mixed.ts\n+mixed preview\n*** End Patch', status: 'unknown' } }] } } },
      { type: 'assistant', content: '', raw: { uuid: 'command-card', message: { content: [{ type: 'tool_use', id: 'cmd', name: 'bash', input: {
        command: 'git status', description: 'Inspect repository history', approvalReason: 'Read the protected archive' } }] } } },
      { type: 'user', content: '', raw: { uuid: 'cmd-result', message: { content: [{ type: 'tool_result', tool_use_id: 'cmd', content: 'Archive checked' }] } } },
      { type: 'assistant', content: 'Before compact boundary', raw: { uuid: 'before', message: { content: [{ type: 'text', text: 'Before compact boundary' }] } } },
      { type: 'assistant', content: '', timestamp: '2026-10-02T10:30:00Z', raw: { uuid: 'cmp-timed', isCompactSummary: true,
        summarizeMetadata: { native: true, status: 'completed', timestamp: '2026-10-02T10:30:00Z', timestampSource: 'item' }, message: { content: [{ type: 'text', text: '' }] } } },
      { type: 'assistant', content: 'After compact boundary', raw: { uuid: 'after', message: { content: [{ type: 'text', text: 'After compact boundary' }] } } },
      { type: 'assistant', content: '', raw: { uuid: 'cmp-unknown', isCompactSummary: true,
        summarizeMetadata: { native: true, status: 'completed' }, message: { content: [{ type: 'text', text: '' }] } } },
      { type: 'user', content: '', raw: { type: 'user', uuid: 'image-only', message: { role: 'user', content: [{ type: 'image', src: image }] } } },
    ];
    window.setSessionId?.('thread-rendering');
    window.beginCodexHistoryPage?.(JSON.stringify({ pageId: 'rendering', sessionId: 'thread-rendering', mode: 'replace' }));
    window.appendCodexHistoryPageBatch?.('rendering', JSON.stringify(messages));
    window.completeCodexHistoryPage?.(JSON.stringify({ pageId: 'rendering', sessionId: 'thread-rendering', mode: 'replace', source: 'native',
      cursor: null, hasMore: false, fromTurn: 0, toTurn: 2, totalTurns: 2, loadedMessageCount: messages.length }));
  });
  await expect(page.getByText('Batch Edit Files', { exact: true })).toBeVisible();
  await page.locator('.edit-group-header[aria-expanded=false]').click();
  await expect(page.locator('.file-list-item')).toHaveCount(5);
  await expect(page.locator('.patch-change-kind, .patch-diff-toggle, .patch-error-output')).toHaveCount(0);
  await expect(page.locator('[data-tool-id="failed-patch"] .tool-status-indicator.error')).toHaveCount(1);
  await expect(page.locator('[data-tool-id="mixed-patch"] .tool-status-indicator.unknown')).toHaveCount(1);
  await expect(page.locator('[data-tool-id="mixed-patch"] .tool-status-indicator.pending')).toHaveCount(0);
  await expect(page.getByText('apply_patch verification failed: Failed to find expected lines', { exact: true })).toHaveCount(0);
  await expect(page.locator('.native-compaction-boundary')).toHaveCount(2);
  const boundaryWidth = await page.locator('.native-compaction-boundary').first().evaluate((node) => node.getBoundingClientRect().width);
  expect(boundaryWidth).toBeGreaterThan((page.viewportSize()?.width ?? 0) * 0.8);
  await expect(page.locator('.native-compaction-boundary time')).toHaveAttribute('datetime', '2026-10-02T10:30:00.000Z');
  await expect(page.locator('.native-compaction-boundary').last()).toContainText('Time unavailable');
  await expect(page.locator('.messages-container')).not.toContainText('Files mentioned by the user');
  await expect(page.locator('.messages-container')).not.toContainText('Distinguish instructions');
  await expect(page.locator('.message.user .message-content img')).toHaveCount(0);
  await expect(page.locator('.message.user .user-message-images img')).toHaveCount(3);
  await expect(page.locator('.message.user').last().locator('.message-content')).toHaveCount(0);
  const firstUser = page.locator('.message.user').first();
  await firstUser.scrollIntoViewIfNeeded();
  await expect(firstUser).toContainText('Please fix these screenshots.');
  const bubbleColors = await firstUser.evaluate((node) => {
    const style = getComputedStyle(node);
    return { user: style.getPropertyValue('--color-message-user-bg').trim(), theme: getComputedStyle(document.documentElement).getPropertyValue('--color-message-user-bg').trim() };
  });
  expect(bubbleColors.user).toBe(bubbleColors.theme);
  await page.screenshot({ path: `../.workflow/codex-rendering-images-${testInfo.project.name}.png` });
  const thumbnail = firstUser.locator('.message-image-block').first();
  await thumbnail.focus();
  await thumbnail.press('Enter');
  await expect(page.getByRole('dialog', { name: 'Preview', exact: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(thumbnail).toBeFocused();
  await page.locator('.file-list-item[title*="src/old.ts"] .edit-line').first().click();
  await expect(page.locator('[data-tool-id="patch"]').filter({ hasText: 'new value' })).toHaveCount(1);
  const failedHeader = page.locator('[data-tool-id="failed-patch"] .edit-line-toggle').first();
  await failedHeader.focus();
  await failedHeader.press('Enter');
  await expect(page.getByText('apply_patch verification failed: Failed to find expected lines', { exact: true })).toBeVisible();
  await failedHeader.press('Enter');
  await page.locator('.activity-row[data-kind="command"] .activity-toggle').click();
  await expect(page.locator('.activity-detail')).toContainText('Read the protected archive');
  await expect(page.locator('.activity-label')).toContainText('Inspect repository history');
  await page.locator('[data-tool-id="patch"]').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `../.workflow/codex-rendering-tools-${testInfo.project.name}.png` });
  await page.locator('.native-compaction-boundary').first().scrollIntoViewIfNeeded();
  await page.screenshot({ path: `../.workflow/codex-rendering-compact-${testInfo.project.name}.png` });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  expect(overflow).toBe(false);
  expect(await sentMessages(page)).toEqual([]);
  const refreshedPaths = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter((message) => message.startsWith('refresh_file:'))
    .map((message) => (JSON.parse(message.slice('refresh_file:'.length)) as { filePath: string }).filePath));
  expect(refreshedPaths).toEqual(expect.arrayContaining(['src/added.ts', 'src/moved.ts', 'src/gone.ts']));
  expect(refreshedPaths).not.toContain('src/failed.ts');
  expect(refreshedPaths).not.toContain('src/mixed.ts');
});

test('image drafts stay in their webview when another tab opens or remounts its input', async ({ page, context }) => {
  test.setTimeout(60_000);
  const otherPage = await context.newPage();
  await otherPage.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(otherPage.locator('.input-editable')).toBeVisible();
  await otherPage.locator('.header .codicon-settings-gear').locator('..').click();
  await expect(otherPage.locator('.input-editable')).toHaveCount(0);

  await page.locator('.input-editable').evaluate((editable) => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 2;
    const base64 = canvas.toDataURL('image/png').split(',')[1];
    const clipboard = new DataTransfer();
    clipboard.items.add(new File([Uint8Array.from(atob(base64), byte => byte.charCodeAt(0))], 'shot.png', { type: 'image/png' }));
    editable.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.attachment-item')).toHaveCount(1);

  const newPage = await context.newPage();
  await newPage.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(newPage.locator('.input-editable')).toBeVisible();
  await expect(newPage.locator('.attachment-item')).toHaveCount(0);

  await otherPage.locator('button:has(.codicon-arrow-left)').click();
  await expect(otherPage.locator('.input-editable')).toBeVisible();
  await expect(otherPage.locator('.attachment-item')).toHaveCount(0);

  await page.locator('.header .codicon-settings-gear').locator('..').click();
  await expect(page.locator('.input-editable')).toHaveCount(0);
  await page.locator('button:has(.codicon-arrow-left)').click();
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await page.locator('.attachment-remove').click();
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(page.locator('.attachment-item')).toHaveCount(0);
});

test('native image preparation preserves the draft until the owned reply arrives', async ({ page }) => {
  const editable = page.locator('.input-editable');
  await editable.fill('prompt with screenshot');
  const requestId = await requestScreenshot(page);
  await editable.press('Enter');
  await expect(editable).toHaveText('prompt with screenshot');
  expect(await sentMessages(page)).toEqual([]);

  await deliverScreenshot(page, requestId);
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['prompt with screenshot']);
  expect(await page.evaluate(() => (window as InputTestWindow).__sentAttachments[0])).toHaveLength(1);
  await expect(editable).toBeEmpty();
  await expect(page.locator('.chat-input-box .attachment-item')).toHaveCount(0);
});

for (const withDomPaste of [false, true]) {
  test(`native image captures keep intentional identical pastes with a DOM echo: ${withDomPaste}`, async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-10-12T00:00:00Z'));
    const editable = page.locator('.input-editable');
    await editable.fill('two deliberate captures');
    const base64 = await page.evaluate(() => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 1;
      canvas.getContext('2d')!.fillStyle = '#ff0000';
      canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
      return canvas.toDataURL('image/png').split(',')[1];
    });
    if (withDomPaste) {
      await editable.evaluate((input, data) => {
        const clipboard = new DataTransfer();
        clipboard.items.add(new File([Uint8Array.from(atob(data), byte => byte.charCodeAt(0))], 'a.png', { type: 'image/png' }));
        input.dispatchEvent(new ClipboardEvent('paste', { clipboardData: clipboard, bubbles: true, cancelable: true }));
      }, base64);
      await expect(page.locator('.attachment-item')).toHaveCount(1);
    }
    const pasteCapturedImage = (snapshotId: string) => page.evaluate(({ snapshotId, base64 }) => {
      const bridge = window as InputTestWindow;
      window.dispatchEvent(new CustomEvent('java-request-paste-image', {
        detail: { snapshotId, scopeId: bridge.__nativePasteScope },
      }));
      const { requestId } = JSON.parse(bridge.__nativePasteRequests.at(-1)!);
      window.dispatchEvent(new CustomEvent('java-paste-image', { detail: { requestId, mediaType: 'image/png', base64 } }));
      return requestId as string;
    }, { snapshotId, base64 });
    const firstRequestId = await pasteCapturedImage('first-capture');
    await expect(page.locator('.attachment-item')).toHaveCount(1);
    await pasteCapturedImage('second-capture');
    await expect(page.locator('.attachment-item')).toHaveCount(2);
    await page.evaluate(({ requestId, base64 }) => window.dispatchEvent(new CustomEvent('java-paste-image', {
      detail: { requestId, mediaType: 'image/png', base64 },
    })), { requestId: firstRequestId, base64 });
    await editable.press('Enter');
    await expect.poll(() => sentMessages(page)).toEqual(['two deliberate captures']);
    expect(await page.evaluate(() => (window as InputTestWindow).__sentAttachments[0].map(({ data }) => data)))
      .toEqual([base64, base64]);
  });
}

test('leaving and returning to chat discards the previous native image request', async ({ page }) => {
  const requestId = await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('java-request-paste-image'));
    return (window as InputTestWindow).__nativePasteRequests[0];
  });
  await page.locator('.header .codicon-settings-gear').locator('..').click();
  await expect(page.locator('.input-editable')).toHaveCount(0);
  await page.locator('button:has(.codicon-arrow-left)').click();
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.evaluate((requestId) => window.dispatchEvent(new CustomEvent('java-paste-image', {
    detail: { requestId, mediaType: 'image/png', base64: 'STALE' },
  })), requestId);
  await expect(page.locator('.attachment-item')).toHaveCount(0);
  await page.locator('.input-editable').fill('fresh draft');
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['fresh draft']);
});

test('alternating DOM and native pastes preserves the final deliberate A/B/A image', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-01T00:00:00Z'));
  const imageA = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    canvas.getContext('2d')!.fillStyle = '#ff0000';
    canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  const pasteDom = () => page.locator('.input-editable').evaluate((editable, base64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), byte => byte.charCodeAt(0))], 'a.png', { type: 'image/png' }));
    editable.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, imageA);
  await pasteDom();
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await page.evaluate((base64) => window.dispatchEvent(new CustomEvent('java-paste-image', {
    detail: { base64, mediaType: 'image/png' },
  })), imageA);
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    canvas.getContext('2d')!.fillStyle = '#0000ff';
    canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
    window.dispatchEvent(new CustomEvent('java-paste-image', {
      detail: { base64: canvas.toDataURL('image/png').split(',')[1], mediaType: 'image/png' },
    }));
  });
  await expect(page.locator('.attachment-item')).toHaveCount(2);
  await pasteDom();
  await expect(page.locator('.attachment-item')).toHaveCount(3);
  await page.locator('.input-editable').fill('three images');
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['three images']);
  const attachments = await page.evaluate(() => (window as InputTestWindow).__sentAttachments[0]);
  expect(attachments.map(({ data }) => data)).toEqual([imageA, attachments[1].data, imageA]);
  expect(attachments[1].data).not.toBe(imageA);
});

test('native Enter preserves the draft until prepared attachments commit', async ({ page }) => {
  const editable = page.locator('.input-editable');
  await editable.fill('prompt with screenshot');
  await page.evaluate(async () => {
    const bridge = window as InputTestWindow;
    window.dispatchEvent(new CustomEvent('java-request-paste-image', {
      detail: { snapshotId: 'current-snapshot', scopeId: bridge.__nativePasteScope },
    }));
    const { requestId } = JSON.parse(bridge.__nativePasteRequests[0]);
    window.dispatchEvent(new CustomEvent('java-paste-image', { detail: {
      requestId, mediaType: 'image/png',
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==',
    } }));
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    const input = document.querySelector('.input-editable')!;
    for (const type of ['keydown', 'keyup']) input.dispatchEvent(new KeyboardEvent(type, {
      key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true,
    }));
  });
  expect(await sentMessages(page)).toEqual([]);
  await expect(editable).toHaveText('prompt with screenshot');
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await editable.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['prompt with screenshot']);
  expect(await page.evaluate(() => (window as InputTestWindow).__sentAttachments[0])).toHaveLength(1);
});

test('an old native offer cannot claim a remounted chat draft', async ({ page }) => {
  const oldScope = await page.evaluate(() => (window as InputTestWindow).__nativePasteScope);
  expect(oldScope).toBeTruthy();
  await page.locator('.header .codicon-settings-gear').locator('..').click();
  await expect(page.locator('.input-editable')).toHaveCount(0);
  expect(await page.evaluate(() => (window as InputTestWindow).__nativePasteScope)).toBe('');
  await page.locator('button:has(.codicon-arrow-left)').click();
  await expect(page.locator('.input-editable')).toBeVisible();
  const newScope = await page.evaluate(() => (window as InputTestWindow).__nativePasteScope);
  expect(newScope).not.toBe(oldScope);
  await page.evaluate((scopeId) => window.dispatchEvent(new CustomEvent('java-request-paste-image', {
    detail: { snapshotId: 'captured-before-settings', scopeId },
  })), oldScope);
  expect(await page.evaluate(() => (window as InputTestWindow).__nativePasteRequests)).toEqual([]);
  await page.locator('.input-editable').fill('new draft');
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['new draft']);
});

test('DOM A then native B/A keeps all images without an initial A echo', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-10-01T00:00:00Z'));
  const imageA = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    canvas.getContext('2d')!.fillStyle = '#ff0000';
    canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('.input-editable').evaluate((editable, base64) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(base64), byte => byte.charCodeAt(0))], 'a.png', { type: 'image/png' }));
    editable.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  }, imageA);
  await expect(page.locator('.attachment-item')).toHaveCount(1);
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    canvas.getContext('2d')!.fillStyle = '#0000ff';
    canvas.getContext('2d')!.fillRect(0, 0, 1, 1);
    window.dispatchEvent(new CustomEvent('java-paste-image', {
      detail: { base64: canvas.toDataURL('image/png').split(',')[1], mediaType: 'image/png' },
    }));
  });
  await expect(page.locator('.attachment-item')).toHaveCount(2);
  await page.evaluate((base64) => window.dispatchEvent(new CustomEvent('java-paste-image', {
    detail: { base64, mediaType: 'image/png' },
  })), imageA);
  await expect(page.locator('.attachment-item')).toHaveCount(3);
  await page.locator('.input-editable').fill('three images');
  await page.locator('.input-editable').press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['three images']);
  expect(await page.evaluate(() => (window as InputTestWindow).__sentAttachments[0])).toHaveLength(3);
});

async function expectCenteredPreview(page: Page) {
  const preview = page.locator('.image-preview-content');
  await expect(preview).toBeInViewport({ ratio: 1 });
  const offset = await preview.evaluate(img => {
    const rect = img.getBoundingClientRect();
    return {
      x: Math.abs(rect.left + rect.width / 2 - innerWidth / 2),
      y: Math.abs(rect.top + rect.height / 2 - innerHeight / 2),
    };
  });
  expect(offset.y).toBeLessThan(1);
  expect(offset.x).toBeLessThan(1);
}

test('a draft image previews at increased zoom and closes without removing the attachment', async ({ page }) => {
  await page.evaluate(() => localStorage.setItem('fontSizeLevel', '5'));
  await page.reload();
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 1600;
    canvas.height = 900;
    window.dispatchEvent(new CustomEvent('java-paste-image', {
      detail: { base64: canvas.toDataURL().split(',')[1], mediaType: 'image/png' },
    }));
  });
  const attachment = page.locator('.attachment-item');
  await attachment.press('Enter');
  await expectCenteredPreview(page);
  await page.locator('.image-preview-overlay').click({ position: { x: 5, y: 5 } });
  await expect(page.locator('.image-preview-overlay')).toHaveCount(0);
  await expect(attachment).toBeFocused();
});

test('a screenshot in a long reply previews in the center of the viewport after scrolling', async ({ page }) => {
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 980;
    canvas.height = 1200;
    const content = 'Checking the layout.\n\n'.repeat(60) + `![Screenshot](${canvas.toDataURL()})\n\nDone.`;
    window.setSessionId?.('scrolled-preview');
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content }]));
  });
  const thumbnail = page.locator('.message.assistant .markdown-content img');
  await thumbnail.evaluate(image => (image as HTMLImageElement).decode());
  await thumbnail.evaluate(image => image.scrollIntoView({ block: 'center' }));
  const scrollTop = () => page.locator('.messages-container').evaluate(el => el.scrollTop);
  const previousScroll = await scrollTop();
  expect(previousScroll).toBeGreaterThan(0);
  await thumbnail.click();
  await expectCenteredPreview(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('.image-preview-overlay')).toHaveCount(0);
  expect(await scrollTop()).toBe(previousScroll);
  await expect(thumbnail).toHaveCSS('border-top-style', 'solid');
  await expect(thumbnail).toHaveCSS('border-top-left-radius', '8px');
});

test('inline activity visually separates commands from successful and failed output', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId?.('command-output');
    window.updateMessages?.(JSON.stringify(['ok', 'error'].flatMap(id => [
      { type: 'assistant', raw: { uuid: id, message: { content: [
        { type: 'tool_use', name: 'Bash', id, input: { command: `pwd\ncat ${id}.txt` } },
      ] } } },
      { type: 'user', raw: { uuid: id + '-result', message: { content: [
        { type: 'tool_result', tool_use_id: id, content: `/project\n${id}`, is_error: id === 'error' },
      ] } } },
    ])));
  });
  for (const id of ['ok', 'error']) {
    const row = page.locator(`.activity-row[data-tool-id="${id}"]`);
    await row.locator('.activity-toggle').click();
    const commandLabel = row.locator('.activity-command-label');
    await expect(commandLabel).toHaveText('Command');
    await expect(commandLabel.getByRole('button', { name: 'Copy command' })).toBeVisible();
    await expect(row.locator('.activity-input pre')).toHaveText(`pwd\ncat ${id}.txt`);
    const outputLabel = row.locator('.activity-output-label');
    await expect(outputLabel).toHaveText(id === 'error' ? 'Output · Failed' : 'Output');
    await expect(outputLabel).toHaveCSS('border-top-style', 'solid');
    await expect(outputLabel.getByRole('button', { name: 'Copy output' })).toBeVisible();
    await expect(row.locator('.activity-output')).toHaveText(`/project\n${id}`);
  }
});

test('inline activity scrolls a multiline command when wheeling beyond its short lines', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const command = Array.from({ length: 24 }, (_, i) => `echo ${i}`).join('\n');
  await page.evaluate(command => {
    window.setSessionId?.('command-scroll');
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', raw: {
      uuid: 'multiline', message: { content: [
        { type: 'tool_use', name: 'Bash', id: 'script', input: { command } },
      ] },
    } }]));
  }, command);
  await page.locator('.activity-toggle').click();
  const input = page.locator('.activity-input');
  const code = input.locator('pre');
  await expect(code).toHaveText(command);
  // The center of the row is past the longest line.
  await input.hover();
  await page.mouse.wheel(0, 100);
  await expect.poll(() => code.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

test('inline activity keeps the same paragraph gaps when hovered, expanded or collapsed', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId?.('activity-spacing');
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', raw: {
      uuid: 'spacing', message: { content: [
        { type: 'text', text: '先检查当前项目的目录结构，再确认组件的位置。' },
        { type: 'tool_use', name: 'Bash', id: 'pwd', input: { command: 'pwd' } },
        { type: 'text', text: '已经找到组件。' },
      ] },
    } }]));
  });
  const summary = page.locator('.activity-summary');
  const gaps = () => summary.evaluate(button => {
    const group = button.closest('.inline-activity')!;
    const [before, after] = group.closest('.message-content')!.querySelectorAll('p');
    const rect = button.getBoundingClientRect();
    const scale = rect.height / (button as HTMLElement).offsetHeight;
    return {
      above: Math.round((rect.top - before.getBoundingClientRect().bottom) / scale),
      below: Math.round((after.getBoundingClientRect().top - group.getBoundingClientRect().bottom) / scale),
    };
  });
  await expect(summary).toHaveAttribute('aria-expanded', 'true');
  const spacing = { above: 7, below: 12 };
  expect(await gaps()).toEqual(spacing);
  await summary.hover();
  expect(await gaps()).toEqual(spacing);
  await summary.click();
  await expect(page.locator('.activity-row')).toHaveCount(0);
  expect(await gaps()).toEqual(spacing);
});

test('agy background tasks stay visible between prompts without offering a foreground interrupt', async ({ page }) => {
  await page.locator('.button-area-left .selector-button').nth(1).click();
  await page.locator('[data-provider-id="gemini"]').click();
  await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', 'gemini');
  await page.evaluate(() => {
    window.setSessionId?.('agy-session');
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'Check the build' },
      { type: 'assistant', raw: { uuid: 'check', message: { content: [
        { type: 'tool_use', id: 'list', name: 'manage_task', input: { Action: 'list' } },
        { type: 'tool_use', id: 'check', name: 'manage_task', input: { Action: 'status', TaskId: 'agy-session/task-7' } },
      ] } } },
      { type: 'user', raw: { uuid: 'result', message: { content: [
        { type: 'tool_result', tool_use_id: 'check', content: 'Task: agy-session/task-7\nStatus: RUNNING' },
      ] } } },
    ]));
    window.onTaskEvent?.(JSON.stringify({ subtype: 'gemini_background_tasks_changed', session_id: 'agy-session',
      tasks: [{ task_id: 'agy-session/task-7', task_type: 'run_command', description: 'Build packages' }] }));
  });
  await expect(page.locator('.message.user')).toContainText('Check the build');
  await expect(page.locator('.message.assistant .inline-tool')).toHaveCount(0);
  const pill = page.locator('.claude-bg-pill');
  await expect(pill).toContainText('1 background task');
  await pill.click();
  const panel = page.getByRole('dialog', { name: 'Background tasks' });
  await panel.getByRole('button', { name: /Build packages/ }).click();
  await expect(panel).toContainText('agy-session/task-7');
  await expect(page.locator('.claude-bg-stop, .button-area .stop-button')).toHaveCount(0);
  await page.evaluate(() => window.onTaskEvent?.(JSON.stringify({
    subtype: 'gemini_background_tasks_changed', session_id: 'agy-session', tasks: [],
  })));
  await expect(pill).toHaveCount(0);
  await expect(panel).toHaveCount(0);
  const receipt = page.locator('.message.assistant .inline-tool');
  await expect(receipt).toHaveCount(1);
  await receipt.locator('.task-header').click();
  await expect(receipt).toContainText('Status: RUNNING');
});

test('agy background task failures remain inspectable when the receipt arrives later', async ({ page }) => {
  await page.locator('.button-area-left .selector-button').nth(1).click();
  await page.locator('[data-provider-id="gemini"]').click();
  await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', 'gemini');
  const calls = [
    { type: 'user', content: 'Stop the build' },
    { type: 'assistant', raw: { uuid: 'stop', message: { content: [
      { type: 'tool_use', id: 'kill', name: 'manage_task', input: { Action: 'kill', TaskId: 'job' } },
    ] } } },
  ];
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify(messages)), calls);
  const receipt = page.locator('.message.assistant .inline-tool');
  await expect(receipt).toContainText('Stop task');
  await page.evaluate(messages => window.updateMessages?.(JSON.stringify([...messages,
    { type: 'user', raw: { uuid: 'denied', message: { content: [
      { type: 'tool_result', tool_use_id: 'kill', is_error: true, content: 'Permission denied' },
    ] } } },
  ])), calls);
  await expect(receipt.locator('.tool-status-indicator.error')).toHaveCount(1);
  await receipt.locator('.task-header').click();
  await expect(receipt).toContainText('Permission denied');
});

for (const [provider, name] of [
  ['claude', 'Bash'], ['codex', 'exec_command'], ['grok', 'run_terminal_cmd'], ['kimi', 'Shell'],
  ['opencode', 'bash'], ['pi', 'bash'], ['omp', 'bash'], ['dsh', 'shell_command'],
  ['gemini', 'run_command'], ['minimax', 'execute_command'], ['zcode', 'shell'],
]) {
  test(`inline activity follows the latest group in ${provider}`, async ({ page }, testInfo) => {
    if (provider === 'claude') {
      await page.evaluate(() => localStorage.setItem('language', 'zh'));
      await page.reload();
      await expect(page.locator('.input-editable')).toBeVisible();
    } else {
      await page.locator('.button-area-left .selector-button').nth(1).click();
      await page.locator(`[data-provider-id="${provider}"]`).click();
    }
    await expect(page.locator('.button-area').first()).toHaveAttribute('data-provider', provider);
    const call = (id: string, tool: string, input: object) => ({
      type: 'assistant', raw: { uuid: id, message: { content: [{ type: 'tool_use', name: tool, id, input }] } },
    });
    const receipt = (id: string, failed = false) => ({
      type: 'user', raw: { uuid: id + '-result', message: {
        content: [{ type: 'tool_result', tool_use_id: id, content: failed ? 'Not found' : 'ok', is_error: failed }],
      } },
    });
    const prose = (id: string, text: string) => ({
      type: 'assistant', raw: { uuid: id, message: { content: [{ type: 'text', text }] } },
    });
    const messages = [
      { type: 'user', content: '检查这两个文件的引用和截图' },
      prose('start', '我会先确认组件和服务的调用关系，再检查窄栏下的显示效果。'),
      call('c', name, provider === 'gemini' ? { CommandLine: 'ls src' } : { command: 'ls src' }),
    ];
    const publish = () => page.evaluate(data => window.updateMessages?.(JSON.stringify(data)), messages);
    await page.evaluate(id => {
      window.setSessionId?.('inline-' + id);
      window.onStreamStart?.();
    }, provider);
    await publish();
    const summaries = page.locator('.activity-summary');
    await expect(summaries.first()).toHaveAttribute('aria-expanded', 'true');
    messages.push(receipt('c', true), call('s', 'WebSearch', { query: 'Vue component props' }), receipt('s'),
      prose('p', '找到了入口，接下来核对文件路径和预览图。'));
    await publish();
    await expect(summaries).toHaveCount(1);
    await expect(summaries.first()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.activity-row.error')).toHaveCount(1);
    await expect(summaries.first()).toHaveText(provider === 'claude' ? '1 条命令 · 1 次搜索' : '1 command · 1 search');
    messages.push(call('f', 'Read', { file_path: '/src/App.vue' }), receipt('f'),
      call('j', 'view_file', { AbsolutePath: '/src/Main.java' }), receipt('j'),
      call('i', 'imageView', { path: '/src/preview.png' }), receipt('i'));
    await publish();
    await expect(summaries.first()).toHaveAttribute('aria-expanded', 'false');
    await expect(summaries.last()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.activity-file-icon svg')).toHaveCount(3);
    await expect(page.locator('.activity-row.error')).toHaveCount(0);
    await summaries.first().press('Enter');
    await expect(page.locator('.activity-row.error')).toHaveCount(1);
    await page.locator('.activity-row.error button.activity-toggle').click();
    await expect(page.locator('.activity-output')).toHaveText('Not found');
    messages.push(prose('end', '已检查完文件与截图。'));
    await publish();
    await page.evaluate(() => window.onStreamEnd?.());
    await expect(summaries.first()).toHaveAttribute('aria-expanded', 'true');
    await expect(summaries.last()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.activity-row.pending')).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    if (provider === 'claude') await page.screenshot({ path: testInfo.outputPath('inline.png'), animations: 'disabled' });
    // Re-open the same transcript in a different session. User overrides
    // should not follow identical call IDs into that session.
    await page.evaluate(({ provider, messages }) => {
      window.clearMessages?.();
      window.setSessionId?.('history-' + provider);
      window.updateMessages?.(JSON.stringify(messages));
    }, { provider, messages });
    await expect(summaries).toHaveCount(2);
    await expect(summaries.first()).toHaveAttribute('aria-expanded', 'false');
    await expect(summaries.last()).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('.activity-row .activity-label')).toHaveText(['App.vue', 'Main.java', 'preview.png']);
    if (provider === 'claude') await page.screenshot({ path: testInfo.outputPath('restored.png'), animations: 'disabled' });
    expect(await sentMessages(page)).toEqual([]);
  });
}

const colorQuestions = [{ question: 'Which color?', multiSelect: false, options: [{ label: 'Blue', description: '' }] }];

async function answerColorQuestion(page: Page, requestId: string, toolUseId: string, answer: string) {
  await page.evaluate(request => window.showAskUserQuestionDialog?.(JSON.stringify(request)),
    { requestId, toolUseId, toolName: 'AskUserQuestion', questions: colorQuestions });
  const dialog = page.locator('.ask-user-question-dialog');
  await dialog.locator('textarea').fill(answer);
  await dialog.locator('.action-button.primary').click();
  await expect(dialog).toBeHidden();
}

test('Claude retains an early AskUserQuestion answer only until the transcript clears', async ({ page }) => {
  await answerColorQuestion(page, 'early', 'call', 'Green');
  await page.evaluate(() => window.setSessionId?.('first'));
  const restore = () => page.evaluate(questions => window.updateMessages?.(JSON.stringify([
    { type: 'user', content: 'Choose', raw: { uuid: 'prompt' } },
    { type: 'assistant', raw: { content: [
      { type: 'tool_use', name: 'AskUserQuestion', id: 'call', input: { questions } },
    ] } },
  ])), colorQuestions);
  await restore();
  const prompt = page.locator('.message.user');
  const anchor = await prompt.getAttribute('data-message-anchor-id');
  await expect(page.locator('.message.assistant .request-record summary')).toContainText('Green');
  await page.locator('.header .codicon-settings-gear').locator('..').click();
  await expect(page.locator('.input-editable')).toHaveCount(0);
  await page.locator('button:has(.codicon-arrow-left)').click();
  await expect(prompt).toHaveAttribute('data-message-anchor-id', anchor!);
  await expect(page.locator('.message.assistant .request-record summary')).toContainText('Green');
  await page.evaluate(() => window.clearMessages?.());
  await expect(prompt).toHaveCount(0);
  await restore();
  await expect(page.locator('.message.assistant .inline-tool')).toHaveCount(1);
  await expect(page.locator('.request-record')).toHaveCount(0);
  await expect(prompt).not.toHaveAttribute('data-message-anchor-id', anchor!);

  const restoredAnchor = await prompt.getAttribute('data-message-anchor-id');
  await answerColorQuestion(page, 'after-clear', 'call', 'Orange');
  await expect(page.locator('.request-record summary')).toContainText('Orange');
  // Replaying the current session ID after clear must not flip the scope back to anonymous.
  await page.evaluate(() => window.setSessionId?.('first'));
  await expect(page.locator('.request-record summary')).toContainText('Orange');
  await expect(prompt).toHaveAttribute('data-message-anchor-id', restoredAnchor!);
});

test('Claude keeps each AskUserQuestion answer beside its call as the same reply grows', async ({ page }) => {
  const call = (id: string) => ({ type: 'tool_use', name: 'AskUserQuestion', id, input: { questions: colorQuestions } });
  const blocks: object[] = [{ type: 'text', text: 'Opening' }];
  const messages = [
    { type: 'user', content: 'Choose colors' },
    { type: 'assistant', raw: { message: { content: blocks } } },
  ];
  const publish = () => page.evaluate(rows => window.updateMessages?.(JSON.stringify(rows)), messages);
  await publish();
  await expect(page.locator('.message.assistant')).toContainText('Opening');
  // The first dialog beats its tool snapshot, the second follows it.
  await answerColorQuestion(page, 'first', 'q-0', 'Green');
  await expect(page.locator('.request-record')).toHaveCount(1);
  blocks.push(call('q-0'), { type: 'text', text: 'After Green' }, call('q-1'));
  await publish();
  await expect(page.locator('.message.assistant .inline-tool')).toHaveCount(2);
  await answerColorQuestion(page, 'second', 'q-1', 'Orange');
  blocks.push({ type: 'text', text: 'After Orange' });
  await publish();
  const order = page.locator('.message.assistant .inline-tool, .request-record summary, .message.assistant .markdown-content');
  await expect(order).toHaveText([/Opening/, /Ask User Question/, /Green/, /After Green/, /Ask User Question/, /Orange/, /After Orange/]);
  messages.push({ type: 'user', content: 'Choose again' },
    { type: 'assistant', raw: { message: { content: [call('q-0')] } } });
  await publish();
  await expect(page.locator('.message.assistant .inline-tool')).toHaveCount(3);
  await expect(page.locator('.request-record')).toHaveCount(2);
  const first = page.locator('.request-record').first();
  await first.locator('summary').click();
  await page.evaluate(() => window.setSessionId?.('colors'));
  await answerColorQuestion(page, 'next', 'q-0', 'Purple');
  await expect(first.locator('.activity-list')).toBeVisible();
  await expect(page.locator('.message.assistant').last().locator('.request-record summary')).toHaveText([/Purple/]);
  await expect(page.locator('.request-record summary')).toHaveText([/Green/, /Orange/, /Purple/]);
  await page.evaluate(() => window.setSessionId?.('other'));
  await expect(page.locator('.request-record')).toHaveCount(0);
});

for (const timing of ['before', 'after']) {
  test(`Claude keeps an approval beside its command when the call arrives ${timing} the decision`, async ({ page }) => {
    const prompt = { type: 'user', content: 'Run the checks' };
    const command = { type: 'tool_use', id: 'bash-0', name: 'Bash', input: { command: 'ls' } };
    const publish = (...blocks: object[]) => page.evaluate(rows => window.updateMessages?.(JSON.stringify(rows)),
      [prompt, { type: 'assistant', raw: { content: blocks } }]);
    await page.evaluate(prompt => {
      window.updateMessages?.(JSON.stringify([prompt]));
      window.showPermissionDialog?.(JSON.stringify({
        channelId: 'p0', toolName: 'Bash', toolUseId: 'bash-0', dialogToken: 'p0-token', inputs: { command: 'ls' },
      }));
    }, prompt);
    const sheet = page.locator('.permission-dialog-v3');
    const group = page.locator('.message.assistant .content-block').first();
    await expect(page.locator('.message.user + .request-records .request-pending')).toBeVisible();
    if (timing === 'before') {
      await publish(command);
      await expect(group.locator('[data-tool-id="bash-0"]')).toBeVisible();
      await expect(group.locator('.request-pending')).toBeVisible();
      await expect(page.locator('.request-pending')).toHaveCount(1);
    }
    await sheet.locator('.permission-dialog-v3-option').first().click();
    await expect(page.locator('.request-pending')).toHaveCount(0);
    if (timing === 'after') await expect(page.locator('.message.user + .request-records .request-record')).toBeVisible();

    await publish(command, { type: 'text', text: 'Checking matches' },
      { ...command, id: 'bash-1', input: { command: 'grep pattern file' } },
      { type: 'thinking', thinking: 'Reviewing results' });
    await expect(page.locator('.thinking-header')).toBeVisible();
    await expect(page.locator('.request-record')).toHaveCount(1);
    await expect(group.locator('.inline-activity + .request-records summary')).toContainText('Execute Command');
  });
}

test('Claude associates an early answer with an attachment-only turn', async ({ page }) => {
  const earlier = [{ type: 'user', content: 'Earlier' }, { type: 'assistant', content: 'Old answer' }];
  const file = { type: 'attachment', fileName: 'notes.md', mediaType: 'text/markdown' };
  const prompt = { type: 'user', content: '', raw: { clientMessageId: 'file', message: { content: [file] } } };
  const publish = (rows: object[]) => page.evaluate(data => window.updateMessages?.(JSON.stringify(data)), rows);
  await publish([...earlier, prompt]);
  await expect(page.locator('.message.user')).toHaveCount(2);
  await answerColorQuestion(page, 'file-question', 'late', 'Yellow');
  await expect(page.locator('.message.user + .request-records .request-record')).toContainText('Yellow');
  await publish([...earlier, prompt, { type: 'assistant', raw: { content: [
    { type: 'tool_use', name: 'AskUserQuestion', id: 'late', input: { questions: colorQuestions } },
  ] } }]);
  await expect(page.locator('.message.assistant .request-record summary')).toContainText('Yellow');
});

test('Claude distinguishes grouped command decisions without copying arguments', async ({ page }) => {
  const commands = ['ls', 'pwd'].map((command, i) => ({
    type: 'tool_use', id: 'bash-' + i, name: 'Bash', input: { command: command + ' private-argument' },
  }));
  await page.evaluate(content => window.updateMessages?.(JSON.stringify([
    { type: 'user', content: 'Check files' }, { type: 'assistant', raw: { content } },
  ])), commands);
  await expect(page.locator('[data-tool-id="bash-1"]')).toBeVisible();
  for (const cmd of [...commands].reverse()) {
    await page.evaluate(request => window.showPermissionDialog?.(JSON.stringify(request)),
      { channelId: cmd.id, toolUseId: cmd.id, toolName: cmd.name, dialogToken: cmd.id, inputs: cmd.input });
    await page.locator('.permission-dialog-v3-option').first().click();
  }
  const receipts = page.locator('.request-record');
  await expect(receipts).toHaveCount(2);
  await expect(receipts.first()).toContainText('#2 · pwd');
  await expect(receipts.last()).toContainText('#1 · ls');
  expect((await receipts.allTextContents()).join(' ')).not.toContain('private-argument');
});

for (const kind of ['permission', 'plan']) {
  test(`opening approval history with Enter leaves a pending ${kind} untouched`, async ({ page }) => {
    await page.evaluate(() => window.updateMessages?.(JSON.stringify([{ type: 'user', content: 'Check files' }])));
    const request = (id: string) => page.evaluate(channelId => window.showPermissionDialog?.(JSON.stringify({
      channelId, dialogToken: channelId, toolName: 'Bash', inputs: { command: 'pwd' },
    })), id);
    for (const id of ['first', 'second', 'third']) {
      await request(id);
      await page.locator('.permission-dialog-v3-option').first().click();
    }
    const summary = page.locator('.request-record-group > summary');
    await expect(summary).toBeVisible();
    if (kind === 'permission') await request('fourth');
    else await page.evaluate(() => window.showPlanApprovalDialog?.(JSON.stringify({
      requestId: 'plan', dialogToken: 'plan-token', toolName: 'ExitPlanMode', plan: 'Check the changes',
    })));
    // Arm sheet shortcuts, then tab back to the group as a keyboard user would.
    const sheet = page.locator(kind === 'permission' ? '.permission-dialog-v3' : '.plan-approval-dialog');
    await sheet.locator(kind === 'permission' ? '.permission-dialog-v3-option' : '.mode-option').first().focus();
    for (let i = 0; i < 20 && !await summary.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press('Shift+Tab');
    }
    await expect(summary).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.locator('.request-record-group-list')).toBeVisible();
    await page.keyboard.press('1');
    await page.keyboard.press('Escape');
    await expect(sheet).toBeVisible();
    const decisions = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
      .filter(message => /^(permission_decision|plan_approval_response):/.test(message)));
    expect(decisions).toHaveLength(3);
  });
}

test('Claude plan approval sends only the scoped response even after Stop', async ({ page }) => {
  await page.evaluate(() => {
    window.onStreamStart?.();
    window.showPlanApprovalDialog?.(JSON.stringify({
      requestId: 'plan', dialogToken: 'plan-token', toolName: 'ExitPlanMode', plan: 'Pending plan',
    }));
  });
  const plan = page.locator('.plan-approval-dialog');
  await expect(plan).toBeVisible();
  await page.evaluate(() => {
    window.onStreamEnd?.();
    window.showLoading?.('false');
    (window as InputTestWindow).__bridgeMessages = [];
  });
  await plan.locator('.mode-option').last().click();
  await plan.locator('.action-button.primary').click();
  const outgoing = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(m => /^(set_mode|plan_approval_response):/.test(m)));
  expect(outgoing).toHaveLength(1);
  expect(outgoing[0]).toMatch(/^plan_approval_response:/);
  expect(JSON.parse(outgoing[0].slice('plan_approval_response:'.length))).toMatchObject({
    requestId: 'plan', dialogToken: 'plan-token', targetMode: 'bypassPermissions',
  });
});

test('bottom requests share one keyboard owner and preserve the answer, permissions and plan feedback', async ({ page }) => {
  await page.evaluate(() => {
    window.updateMessages?.(JSON.stringify([
      { type: 'user', content: 'Update the checkout' },
      { type: 'assistant', raw: { content: [
        { type: 'tool_use', id: 'plan-1', name: 'ExitPlanMode', input: {} },
        { type: 'text', text: 'Checking the display rules.' },
      ] } },
    ]));
    window.showAskUserQuestionDialog?.(JSON.stringify({ requestId: 'q1', toolName: 'AskUserQuestion', dialogToken: 'q1-token',
      questions: [{ question: 'What should checkout show?', multiSelect: false, options: [{ label: 'Total', description: 'Final price' }] }] }));
  });
  const question = page.locator('.ask-user-question-dialog');
  await expect(question).toBeVisible();
  await question.locator('textarea').fill('Savings and total');
  await page.evaluate(() => {
    window.showPermissionDialog?.(JSON.stringify({ channelId: 'p1', toolName: 'Edit', dialogToken: 'permission-token',
      inputs: { file_path: 'src/cart.less', old_string: 'color: grey', new_string: 'color: green' } }));
    window.showPlanApprovalDialog?.(JSON.stringify({ requestId: 'a1', toolName: 'ExitPlanMode', toolUseId: 'plan-1', dialogToken: 'plan-token',
      plan: '## Checkout\n1. Update prices\n2. Verify totals' }));
  });
  await expect(page.locator('.permission-dialog-overlay')).toHaveCount(1);
  const pending = page.locator('.request-pending');
  await expect(pending).toHaveAttribute('aria-expanded', 'true');
  await expect(pending).toContainText('Queued: 2');
  await pending.click();
  await expect(page.locator('.input-editable')).toBeVisible();
  await expect(pending).toHaveAttribute('aria-expanded', 'false');
  await question.locator('.collapse-toggle-button').click();
  await expect(question.locator('textarea')).toHaveValue('Savings and total');
  await question.locator('.action-button.primary').click();
  const permission = page.locator('.permission-dialog-v3');
  await expect(permission).toBeVisible();
  await expect(permission.locator('.review-file')).toHaveText('src/cart.less');
  await expect(permission).toContainText('color: green');
  await expect(permission).not.toContainText('old_string');
  await permission.locator('.decision-collapse').click();
  await page.keyboard.press('1');
  await expect(page.locator('.permission-restore')).toBeVisible();
  await page.locator('.permission-restore').click();
  await permission.locator('.permission-dialog-v3-option').last().click();
  const plan = page.locator('.plan-approval-dialog');
  await expect(plan).toBeVisible();
  const planBlock = page.locator('.message.assistant .content-block').first();
  await expect(planBlock.locator('.request-pending')).toBeVisible();
  await plan.locator('.action-buttons-right .secondary').click();
  await plan.locator('textarea').fill('Please add a zero-total case.');
  await plan.locator('.collapse-button').click();
  await page.keyboard.press('Enter');
  await page.locator('.plan-approval-dialog-collapsed .expand-button').click();
  await expect(plan.locator('textarea')).toHaveValue('Please add a zero-total case.');
  await page.evaluate(() => {
    const send = window.sendToJava;
    window.sendToJava = message => {
      if (!message.startsWith('plan_approval_response:')) return send?.(message);
      window.sendToJava = send;
      return false;
    };
  });
  await plan.locator('.primary').click();
  await expect(plan.locator('textarea')).toHaveValue('Please add a zero-total case.');
  await expect(page.locator('.request-records details')).toHaveCount(2);
  await plan.locator('.primary').click();
  await expect(page.locator('.permission-dialog-overlay')).toHaveCount(0);
  await expect(pending).toHaveCount(0);
  await expect(page.locator('.request-records details')).toHaveCount(3);
  await expect(planBlock.locator('.request-record')).toContainText('Please add a zero-total case.');
  await expect(page.locator('.input-editable')).toBeVisible();
  const results = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(m => /^(plan_approval_response|permission_decision|ask_user_question_response):/.test(m))
    .map(m => JSON.parse(m.slice(m.indexOf(':') + 1))));
  expect(results).toHaveLength(3);
  expect(results[0]).toMatchObject({ requestId: 'q1', answers: { 'What should checkout show?': 'Savings and total' } });
  expect(results[1]).toMatchObject({ channelId: 'p1', allow: false });
  expect(results[2]).toMatchObject({ requestId: 'a1', approved: false, message: 'Please add a zero-total case.' });
});

test('keys typed for the chat input do not answer the request sheet that hides it', async ({ page }) => {
  await page.locator('.input-editable').click();
  await page.keyboard.type('draft');
  await page.evaluate(() => window.showPermissionDialog?.(JSON.stringify({
    channelId: 'typed', dialogToken: 'typed-token', toolName: 'Bash', inputs: { command: 'rm -rf build' },
  })));
  const sheet = page.locator('.permission-dialog-v3');
  await expect(sheet).toBeVisible();
  await expect(page.locator('.input-editable')).toBeHidden();
  const decisions = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('permission_decision:')).length);
  for (const key of ['1', 'Enter', 'Escape']) await page.keyboard.press(key);
  await expect(sheet).toBeVisible();
  expect(await decisions()).toBe(0);
  await sheet.locator('.permission-dialog-v3-title').click();
  await page.keyboard.press('Enter');
  await expect.poll(decisions).toBe(1);
});

test('bottom requests mark expired approvals separately and keep decisions in their own session', async ({ page }) => {
  await page.evaluate(() => {
    window.setSessionId?.('checkout');
    window.updateMessages?.(JSON.stringify([{ type: 'assistant', content: 'Review the change.' }]));
    window.showPermissionDialog?.(JSON.stringify({
      channelId: 'edit', dialogToken: 'expired-edit', toolName: 'Edit',
      deadlineMs: Date.now() - 1000, inputs: { file_path: 'src/price.ts' },
    }));
  });
  const receipts = page.locator('.request-records details');
  await expect(receipts.locator('summary')).toContainText('Timed out');
  await expect(page.locator('.permission-dialog-v3')).toHaveCount(0);
  await page.evaluate(() => window.showPermissionDialog?.(JSON.stringify({
    channelId: 'edit', dialogToken: 'new-edit', toolName: 'Edit', inputs: { file_path: 'src/price.ts' },
  })));
  const options = page.locator('.permission-dialog-v3-option');
  await options.first().focus();
  await page.keyboard.press('ArrowDown');
  await expect(options.nth(1)).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  await expect(receipts).toHaveCount(2);
  const decisions = await page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('permission_decision:'))
    .map(message => JSON.parse(message.slice(message.indexOf(':') + 1))));
  expect(decisions).toMatchObject([
    { dialogToken: 'expired-edit', allow: false },
    { dialogToken: 'new-edit', allow: true, remember: false },
  ]);
  await page.evaluate(() => window.setSessionId?.('other'));
  await expect(receipts).toHaveCount(0);
});

test('/btw protects follow-ups during a session switch and restores keyboard focus', async ({ page }) => {
  await page.waitForFunction(() => (window as InputTestWindow).__bridgeMessages
    .some(message => message.startsWith('get_session_suppliers:')));
  const asks = () => page.evaluate(() => (window as InputTestWindow).__bridgeMessages
    .filter(message => message.startsWith('ask_side_question:'))
    .map(message => JSON.parse(message.slice('ask_side_question:'.length))));
  const answer = (requestId: string, response: string) => page.evaluate(
    result => window.onSideQuestionResult!(JSON.stringify(result)), { success: true, requestId, response });
  const main = page.locator('.input-editable');
  const followUp = page.locator('.side-question-input');
  await main.fill('/btw First?');
  await main.press('Enter');
  await expect(page.locator('.side-question-pending')).toBeVisible();
  const [first] = await asks();
  expect(first).toMatchObject({ runtimeSessionEpoch: 'epoch-a', supplierId: 'a', sessionId: null, history: [] });
  await answer(first.requestId, 'Private answer');
  await expect(followUp).toBeFocused();
  await followUp.fill('Second?');
  await page.evaluate(() => window.sessionTransitionStarted!('new-id', '', 'backend:restore'));
  await expect(followUp).toBeDisabled();
  await followUp.evaluate(input => input.closest('form')!.requestSubmit());
  expect(await asks()).toHaveLength(1);
  await page.evaluate(() => window.sessionTransitionFailed!('', 'backend:restore'));
  await expect(followUp).toBeEnabled();
  await expect(followUp).toHaveValue('Second?');
  await followUp.press('Enter');
  await expect(page.locator('.side-question-pending')).toBeVisible();
  const second = (await asks())[1];
  expect(second.history).toEqual([{ question: 'First?', response: 'Private answer' }]);
  await answer(second.requestId, 'Second answer');
  await expect(followUp).toBeFocused();
  await page.keyboard.type('Third?');
  await page.keyboard.press('Enter');
  await expect(page.locator('.side-question-pending')).toBeVisible();
  const third = (await asks())[2];
  await main.click();
  await answer(third.requestId, 'Third answer');
  await expect(page.locator('.side-question-pending')).toHaveCount(0);
  await expect(main).toBeFocused();
  await page.evaluate(() => {
    window.sessionTransitionStarted!('new-id', '', 'backend:accept');
    window.clearMessages!(10, 'backend:accept');
  });
  await expect(followUp).toHaveCount(0);
  expect(await sentMessages(page)).toEqual([]);
});

test('/btw advertised by Codex reaches its native send path', async ({ page }) => {
  await switchToCodex(page);
  await page.evaluate(() => window.updateSlashCommands!(JSON.stringify([
    { name: '/btw', description: 'Native command', source: 'builtin' },
  ])));
  const main = page.locator('.input-editable');
  await main.fill('/btw why');
  await main.press('Enter');
  await expect.poll(() => sentMessages(page)).toEqual(['/btw why']);
  await expect(page.locator('.side-question-panel')).toHaveCount(0);
});
