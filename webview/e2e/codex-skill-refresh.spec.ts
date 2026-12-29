import { expect, test, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

type SkillWindow = Window & {
  workspace: string;
  explicit: boolean;
  nextResponse: 'ok' | 'fail' | 'pending';
  reads: string[];
  scans: string[];
  replies: number;
  toggle?: Record<string, unknown>;
  disabled?: boolean;
  sends: Array<{ text: string; skills: { name: string; path: string }[] }>;
};

async function boot(page: Page, { anonymous = false, fail = false } = {}) {
  await page.addInitScript(({ version, anonymous, fail }) => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'codex', codexModel: 'gpt-6.1' }));
    localStorage.setItem('language', 'en');
    if (!anonymous) window.__pendingSessionId = 'current';
    const host = window as SkillWindow;
    host.workspace = '/a';
    host.explicit = false;
    host.nextResponse = fail ? 'fail' : 'ok';
    host.reads = [];
    host.scans = [];
    host.replies = 0;
    host.sends = [];
    window.sendToJava = line => {
      const type = line.split(':')[0];
      const data = () => JSON.parse(line.slice(type.length + 1));
      if (type === 'toggle_skill') host.toggle = data();
      if (type === 'codex_scan_skills') host.scans.push(data().requestId);
      if (type === 'send_message') {
        const { text, codexSettings } = data();
        host.sends.push({ text, skills: codexSettings.skills });
      }
      if (type === 'get_dependency_status') setTimeout(() => window.updateDependencyStatus?.(JSON.stringify({
        'claude-sdk': { status: 'installed', meetsMinimumVersion: true },
        'codex-sdk': { status: 'installed', meetsMinimumVersion: true },
      })), 0);
      if (type === 'get_working_directory' || type === 'set_working_directory') {
        const saved = type === 'set_working_directory';
        const customWorkingDir = saved ? data().customWorkingDir : '';
        if (saved) {
          host.workspace = customWorkingDir === '.' ? '/a' : customWorkingDir;
          host.explicit = true;
        }
        setTimeout(() => window.updateWorkingDirectory?.(JSON.stringify({
          projectPath: '/a', customWorkingDir, saved, effectiveWorkingDir: saved ? host.workspace : undefined,
        })), 0);
      }
      if (type === 'refresh_slash_commands') setTimeout(() => window.updateSlashCommands?.('[]'), 0);
      if (type !== 'codex_native_list_skills') return;
      const { requestId, cwd = host.workspace } = data();
      const cwdExplicit = host.explicit;
      host.reads.push(cwd);
      if (host.nextResponse === 'pending') return;
      const skills = [
        { name: 'review', description: 'Project ' + cwd, path: cwd + '/.agents/skills/review/SKILL.md' },
        { name: 'review', description: 'Personal copy', path: '/user/review/SKILL.md', enabled: !host.disabled },
      ];
      const result = host.nextResponse === 'fail' ? { error: 'read failed' } : {
        data: [{ cwd, skills, errors: [{ message: 'Other file has no frontmatter' }] }],
      };
      setTimeout(() => {
        window.onCodexNativeData?.(JSON.stringify({ requestType: type, requestId, cwd, cwdExplicit, ...result }));
        host.replies++;
      }, 0);
    };
  }, { version: APP_VERSION, anonymous, fail });
  await page.goto('/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.evaluate(() => window.updateSlashCommands?.('[]'));
}

async function notify(page: Page, cwd: string, threadId = 'current') {
  await page.evaluate(({ cwd, threadId }) => {
    window.onCodexRuntimeEvent?.(JSON.stringify({
      kind: 'thread/settings/updated', threadId, rootThreadId: threadId, payload: { cwd },
    }));
  }, { cwd, threadId });
}

async function pick(page: Page, description: string) {
  const editor = page.locator('.input-editable');
  await editor.fill('');
  await editor.pressSequentially('$rev');
  await page.getByText(description, { exact: true }).click();
}

async function send(page: Page, path?: string, previous = 0) {
  const editor = page.locator('.input-editable');
  await editor.press('End');
  await editor.pressSequentially(' hello');
  await editor.press('Enter');
  await expect.poll(() => page.evaluate(offset => (window as SkillWindow).sends.slice(offset), previous))
    .toEqual([{ text: expect.stringContaining('$review'), skills: path ? [{ name: 'review', path }] : [] }]);
}

async function changeDirectory(page: Page, directory = '/b', expectedCwd = directory) {
  await page.locator('.header button:has(.codicon-settings-gear)').click();
  await page.getByText('Environment', { exact: true }).click();
  const input = page.getByPlaceholder('e.g. project1 or leave empty to use project root');
  await input.fill(directory);
  const reads = await page.evaluate(() => (window as SkillWindow).reads.length);
  await input.locator('..').locator('button').click();
  await expect.poll(() => page.evaluate(count => (window as SkillWindow).reads.slice(count), reads)).toContain(expectedCwd);
  await page.locator('button:has(.codicon-arrow-left)').click();
}

test('keeps the chosen duplicate across same-directory and unrelated thread notifications', async ({ page }) => {
  await boot(page);
  await pick(page, 'Personal copy');
  await notify(page, '/a');
  await notify(page, '/old', 'previous');
  await send(page, '/user/review/SKILL.md');
});

test('a late directory event cannot override an explicit Settings choice', async ({ page }) => {
  await boot(page);
  await changeDirectory(page);
  await notify(page, '/a');
  await pick(page, 'Project /b');
  await send(page, '/b/.agents/skills/review/SKILL.md');
});

test('a late root event preserves a skill already selected in the explicit directory', async ({ page }) => {
  await boot(page);
  await changeDirectory(page);
  await pick(page, 'Project /b');
  await notify(page, '/a');
  await send(page, '/b/.agents/skills/review/SKILL.md');
});

for (const response of ['pending', 'fail'] as const) {
  test('drops old paths while the new catalog is ' + response, async ({ page }) => {
    await boot(page);
    await pick(page, 'Project /a');
    await page.evaluate(value => { (window as SkillWindow).nextResponse = value; }, response);
    await changeDirectory(page);
    await send(page);
  });
}

test('closes the old picker when the root workspace changes', async ({ page }) => {
  await boot(page);
  await page.locator('.input-editable').pressSequentially('$rev');
  await expect(page.getByText('Project /a', { exact: true })).toBeVisible();
  await page.evaluate(() => { (window as SkillWindow).workspace = '/b'; });
  await notify(page, '/b');
  await expect(page.getByText('Project /a', { exact: true })).toHaveCount(0);
  await pick(page, 'Project /b');
  await send(page, '/b/.agents/skills/review/SKILL.md');
});

async function startFirstTurn(page: Page) {
  const editor = page.locator('.input-editable');
  await editor.fill('start chat');
  await editor.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as SkillWindow).sends.length)).toBe(1);
}

async function finishFirstTurn(page: Page) {
  await page.evaluate(() => {
    window.setSessionId?.('current');
    window.showLoading?.('true');
    window.onStreamStart?.();
    window.onStreamEnd?.();
    window.showLoading?.('false');
  });
}

test('assigning the first SDK ID preserves the chosen duplicate in a follow-up draft', async ({ page }) => {
  await boot(page, { anonymous: true });
  await startFirstTurn(page);
  await pick(page, 'Personal copy');
  await finishFirstTurn(page);
  await send(page, '/user/review/SKILL.md', 1);
});

test('Java scan remains available after the first SDK ID when native reads fail', async ({ page }) => {
  await boot(page, { anonymous: true, fail: true });
  const checkFallback = async () => {
    await page.evaluate(() => window.updateDollarCommands?.(JSON.stringify([
      { name: 'review', description: 'Java scan', source: 'codex-skill' },
    ])));
    await page.locator('.input-editable').pressSequentially('$rev');
    await expect(page.getByText('Java scan', { exact: true })).toBeVisible();
  };
  await checkFallback();
  await page.locator('.input-editable').press('Escape');
  await startFirstTurn(page);
  await finishFirstTurn(page);
  await checkFallback();
});

test('saving the same effective directory preserves the chosen skill', async ({ page }) => {
  await boot(page);
  await pick(page, 'Personal copy');
  await changeDirectory(page, '.', '/a');
  await notify(page, '/old');
  await send(page, '/user/review/SKILL.md');
});

test('a runtime reset accepts only a new Java scan while native reads fail', async ({ page }) => {
  await boot(page, { fail: true });
  const editor = page.locator('.input-editable');
  await editor.pressSequentially('$rev');
  await page.waitForFunction(() => (window as SkillWindow).scans.length === 1);
  await page.evaluate(() => window.onCodexRuntimeEvent?.(JSON.stringify({ kind: 'runtimeReset' })));
  await editor.fill('');
  await editor.pressSequentially('$rev');
  await page.waitForFunction(() => (window as SkillWindow).scans.length === 2);
  await page.evaluate(() => {
    const [previous, current] = (window as SkillWindow).scans;
    const commands = (description: string) => [{ name: 'review', description, source: 'codex-skill' }];
    window.updateDollarCommands?.(JSON.stringify({ requestId: previous, commands: commands('Stale') }));
    window.updateDollarCommands?.(JSON.stringify(commands('Unscoped')));
    window.updateDollarCommands?.(JSON.stringify({ requestId: current, commands: commands('Fresh') }));
  });
  await expect(page.getByText('Fresh', { exact: true })).toBeVisible();
  await expect(page.getByText(/^(Stale|Unscoped)$/)).toHaveCount(0);
});

test('a confirmed disable after the Skills panel remounts drops the chosen path', async ({ page }) => {
  await boot(page);
  await pick(page, 'Personal copy');
  await page.locator('.header button:has(.codicon-settings-gear)').click();
  const skills = page.getByRole('button', { name: 'Skills', exact: true });
  await skills.click();
  await page.mouse.move(0, 0);
  const row = page.locator('.skill-card').filter({ has: page.getByTitle('/user/review/SKILL.md', { exact: true }) });
  await row.getByTitle('/user/review/SKILL.md', { exact: true }).click();
  await expect(row.getByText('/user/review/SKILL.md', { exact: true })).toBeVisible();
  await row.locator('[data-preview=skill]').click();
  await expect(page.locator('dialog[data-sample=skill]')).toBeVisible();
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => !!(window as SkillWindow).toggle)).toBe(false);
  await row.getByTitle('Click to disable').click();
  await page.waitForFunction(() => !!(window as SkillWindow).toggle);
  await page.locator('[data-settings-tab=prompts]').click();
  const replies = await page.evaluate(() => (window as SkillWindow).replies);
  await skills.click();
  await page.mouse.move(0, 0);
  await page.waitForFunction(count => (window as SkillWindow).replies > count, replies);
  await expect(row.getByTitle('Click to disable')).toBeDisabled();
  await page.evaluate(() => {
    const host = window as SkillWindow;
    host.disabled = true;
    window.skillToggleResult?.(JSON.stringify({ ...host.toggle, success: true, enabled: false }));
  });
  await expect(row.getByTitle('Click to enable')).toBeEnabled();
  await page.locator('button:has(.codicon-arrow-left)').click();
  await send(page);
});
