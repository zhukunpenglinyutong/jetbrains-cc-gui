import { expect, test, type Page } from '@playwright/test';
import { APP_VERSION } from '../src/version/version';

type SkillWindow = Window & {
  workspace: string;
  explicit: boolean;
  nextResponse: 'ok' | 'fail' | 'pending';
  reads: string[];
  sends: Array<{ text: string; skills: { name: string; path: string }[] }>;
};

test.beforeEach(async ({ page }) => {
  await page.addInitScript(version => {
    localStorage.setItem('lastSeenChangelogVersion', version);
    localStorage.setItem('model-selection-state', JSON.stringify({ provider: 'codex', codexModel: 'gpt-6.1' }));
    localStorage.setItem('language', 'en');
    window.__pendingSessionId = 'current';
    const host = window as SkillWindow;
    host.workspace = '/a';
    host.explicit = false;
    host.nextResponse = 'ok';
    host.reads = [];
    host.sends = [];
    window.sendToJava = line => {
      const type = line.split(':')[0];
      const data = () => JSON.parse(line.slice(type.length + 1));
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
        if (saved) {
          host.workspace = data().customWorkingDir;
          host.explicit = true;
        }
        setTimeout(() => window.updateWorkingDirectory?.(JSON.stringify({
          projectPath: '/a', customWorkingDir: saved ? host.workspace : '', saved,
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
        { name: 'review', description: 'Personal copy', path: '/user/review/SKILL.md' },
      ];
      const result = host.nextResponse === 'fail' ? { error: 'read failed' } : {
        data: [{ cwd, skills, errors: [{ message: 'Other file has no frontmatter' }] }],
      };
      setTimeout(() => window.onCodexNativeData?.(JSON.stringify({
        requestType: type, requestId, cwd, cwdExplicit, ...result,
      })), 0);
    };
  }, APP_VERSION);
  await page.goto('/');
  await expect(page.locator('.input-editable')).toBeVisible();
  await page.evaluate(() => window.updateSlashCommands?.('[]'));
});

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

async function send(page: Page, path?: string) {
  const editor = page.locator('.input-editable');
  await editor.press('End');
  await editor.pressSequentially(' hello');
  await editor.press('Enter');
  await expect.poll(() => page.evaluate(() => (window as SkillWindow).sends))
    .toEqual([{ text: expect.stringContaining('$review'), skills: path ? [{ name: 'review', path }] : [] }]);
}

async function changeDirectory(page: Page) {
  await page.locator('.header button:has(.codicon-settings-gear)').click();
  await page.getByText('Environment', { exact: true }).click();
  const input = page.getByPlaceholder('e.g. project1 or leave empty to use project root');
  await input.fill('/b');
  await input.locator('..').locator('button').click();
  await expect.poll(() => page.evaluate(() => (window as SkillWindow).reads.at(-1))).toBe('/b');
  await page.locator('button:has(.codicon-arrow-left)').click();
}

test('keeps the chosen duplicate across same-directory and unrelated thread notifications', async ({ page }) => {
  await pick(page, 'Personal copy');
  await notify(page, '/a');
  await notify(page, '/old', 'previous');
  await send(page, '/user/review/SKILL.md');
});

test('a late directory event cannot override an explicit Settings choice', async ({ page }) => {
  await changeDirectory(page);
  await notify(page, '/a');
  await pick(page, 'Project /b');
  await send(page, '/b/.agents/skills/review/SKILL.md');
});

test('a late root event preserves a skill already selected in the explicit directory', async ({ page }) => {
  await changeDirectory(page);
  await pick(page, 'Project /b');
  await notify(page, '/a');
  await send(page, '/b/.agents/skills/review/SKILL.md');
});

for (const response of ['pending', 'fail'] as const) {
  test('drops old paths while the new catalog is ' + response, async ({ page }) => {
    await pick(page, 'Project /a');
    await page.evaluate(value => { (window as SkillWindow).nextResponse = value; }, response);
    await changeDirectory(page);
    await send(page);
  });
}

test('closes the old picker when the root workspace changes', async ({ page }) => {
  await page.locator('.input-editable').pressSequentially('$rev');
  await expect(page.getByText('Project /a', { exact: true })).toBeVisible();
  await page.evaluate(() => { (window as SkillWindow).workspace = '/b'; });
  await notify(page, '/b');
  await expect(page.getByText('Project /a', { exact: true })).toHaveCount(0);
  await pick(page, 'Project /b');
  await send(page, '/b/.agents/skills/review/SKILL.md');
});
