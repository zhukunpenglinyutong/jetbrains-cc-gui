import {
  dollarCommandProvider,
  resetDollarCommandsState,
  invalidateCodexSkills,
  publishNativeCodexSkills,
  rememberNativeCodexSkill,
  restoreQueuedCodexSkills,
  selectedCodexSkillInputs,
} from './dollarCommandProvider.js';

describe('dollarCommandProvider', () => {
  beforeEach(() => {
    resetDollarCommandsState();
    delete window.updateDollarCommands;
    delete window.__pendingDollarCommands;
  });

  it('distinguishes invalidation from native empty and rejects retired scan replies', async () => {
    const scans: string[] = [];
    window.sendToJava = payload => { scans.push(JSON.parse(payload.slice(payload.indexOf(':') + 1)).requestId); };
    try {
      const signal = new AbortController().signal;
      publishNativeCodexSkills([]);
      expect(await dollarCommandProvider('', signal, true)).toEqual([]);
      expect(scans).toHaveLength(0);
      invalidateCodexSkills();
      const old = dollarCommandProvider('', signal, true);
      invalidateCodexSkills();
      await old;
      const current = dollarCommandProvider('', signal, true);
      expect(scans).toHaveLength(2);
      const reply = (requestId: string) => window.updateDollarCommands?.(JSON.stringify({
        requestId, commands: [{ name: 'review', description: requestId }],
      }));
      reply(scans[0]);
      window.updateDollarCommands?.(JSON.stringify([{ name: 'stale' }]));
      reply(scans[1]);
      reply(scans[0]);
      expect(await current).toEqual([expect.objectContaining({ description: scans[1] })]);
      publishNativeCodexSkills([]);
      reply(scans[1]);
      expect(await dollarCommandProvider('', signal, true)).toEqual([]);
      expect(scans).toHaveLength(2);
    } finally {
      delete window.sendToJava;
    }
  });

  it('excludes disabled Skills and clears a selection after disabling and refreshing', async () => {
    publishNativeCodexSkills([
      { name: 'enabled', path: '/enabled/SKILL.md', enabled: true },
      { name: 'disabled', path: '/disabled/SKILL.md', enabled: false },
    ]);
    const commands = await dollarCommandProvider('', new AbortController().signal);
    expect(commands.map((row) => row.label)).toEqual(['$enabled']);
    rememberNativeCodexSkill(commands[0]);
    expect(selectedCodexSkillInputs('$enabled this change')).toHaveLength(1);

    publishNativeCodexSkills([{ name: 'enabled', path: '/enabled/SKILL.md', enabled: false }]);
    expect(await dollarCommandProvider('', new AbortController().signal)).toEqual([]);
    expect(selectedCodexSkillInputs('$enabled this change')).toEqual([]);
  });

  it('sends the chosen native path and invalidates it after cwd/catalog changes', async () => {
    publishNativeCodexSkills([{ name: 'review', path: '/user/SKILL.md' }, { name: 'review', path: '/repo/SKILL.md' }]);
    const commands = await dollarCommandProvider('', new AbortController().signal);
    rememberNativeCodexSkill(commands[1]);
    expect(selectedCodexSkillInputs('$review this change')).toEqual([{ name: 'review', path: '/repo/SKILL.md' }]);
    window.updateDollarCommands?.(JSON.stringify([{ name: '$stale', source: 'codex-skill' }]));
    expect((await dollarCommandProvider('', new AbortController().signal)).map((row) => row.label)).toEqual(['$review', '$review']);
    publishNativeCodexSkills([{ name: 'review', path: '/user/SKILL.md' }]);
    expect(selectedCodexSkillInputs('$review this change')).toEqual([]);
  });

  it('restores a queued skill only when the draft and current catalog permit it', () => {
    const first = { name: 'check', path: '/one/SKILL.md' };
    const second = { name: 'check', path: '/two/SKILL.md' };
    publishNativeCodexSkills([first, second]);
    expect(restoreQueuedCodexSkills([second], '')).toBe(true);
    expect(restoreQueuedCodexSkills([first], '$check')).toBe(false);
    expect(selectedCodexSkillInputs('$check')).toEqual([second]);
    expect(restoreQueuedCodexSkills([first], '')).toBe(true);
    expect(selectedCodexSkillInputs('$check')).toEqual([first]);
    publishNativeCodexSkills([second]);
    expect(restoreQueuedCodexSkills([first], '')).toBe(false);
    expect(selectedCodexSkillInputs('$check')).toEqual([]);
  });

  it('waits for the backend payload instead of returning a loading row', async () => {
    const resultPromise = dollarCommandProvider('', new AbortController().signal);

    window.updateDollarCommands?.(JSON.stringify([
      { name: '$review-code', description: 'Review', source: 'codex-skill' },
    ]));

    await expect(resultPromise).resolves.toEqual([
      expect.objectContaining({
        id: 'review-code',
        label: '$review-code',
        contentType: 'skill',
      }),
    ]);
  });

  it('marks Codex commands that arrived on the dollar channel as commands', async () => {
    const resultPromise = dollarCommandProvider('', new AbortController().signal);

    window.updateDollarCommands?.(JSON.stringify([
      { name: 'review', type: 'command', source: 'codex-command' },
    ]));

    await expect(resultPromise).resolves.toEqual([
      expect.objectContaining({
        id: 'review',
        label: '$review',
        contentType: 'command',
      }),
    ]);
  });

  it('ignores malformed optional metadata without failing the whole payload', async () => {
    const resultPromise = dollarCommandProvider('', new AbortController().signal);

    window.updateDollarCommands?.(JSON.stringify([
      { name: '$review-code', type: { unexpected: true }, source: 42 },
    ]));

    await expect(resultPromise).resolves.toEqual([
      expect.objectContaining({
        id: 'review-code',
        contentType: 'skill',
      }),
    ]);
  });

  it('fails fast after a loading timeout instead of re-waiting on every query', async () => {
    vi.useFakeTimers();
    try {
      const firstPromise = dollarCommandProvider('', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(30000);

      await expect(firstPromise).resolves.toEqual([
        expect.objectContaining({ id: '__error__' }),
      ]);

      // Later queries must resolve immediately, not wait another 30 seconds.
      await expect(
        dollarCommandProvider('', new AbortController().signal)
      ).resolves.toEqual([
        expect.objectContaining({ id: '__error__' }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers when a late payload arrives after a timeout', async () => {
    vi.useFakeTimers();
    try {
      const firstPromise = dollarCommandProvider('', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(30000);
      await expect(firstPromise).resolves.toEqual([
        expect.objectContaining({ id: '__error__' }),
      ]);

      window.updateDollarCommands?.(JSON.stringify([
        { name: '$review-code', source: 'codex-skill' },
      ]));

      await expect(
        dollarCommandProvider('', new AbortController().signal)
      ).resolves.toEqual([
        expect.objectContaining({ id: 'review-code', contentType: 'skill' }),
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
