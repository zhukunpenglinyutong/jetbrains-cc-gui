import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import i18next from 'i18next';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { DialogContext } from '../contexts/DialogContext';
import type { ClaudeMessage } from '../types';
import { advanceTranscriptIdentity } from '../utils/sessionTransitionState';
import { buildCodexPermissionApprovalResult } from '../hooks/codexDialogResults';
import enLocale from '../i18n/locales/en.json';
import { activityTimeline, assistantLayout, type AssistantLayout } from './MessageItem/activityTimeline';
import type { PermissionRequest } from './PermissionDialog';
import {
  FALLBACK_SLOT,
  PERMISSION_GROUP_THRESHOLD,
  RequestJournalProvider,
  RequestRecords,
  useRequestJournal,
  useRequestRecords,
  type Receipt,
} from './RequestJournal';
import {
  buildPermissionGroupBreakdown,
  buildPermissionReceipt,
  formatPermissionToolName,
  resolveNativeDecisionReceipt,
} from './permissionReceipt';

interface Rows {
  session: string;
  keys: string[];
  turns: number[];
  layouts: Map<number, AssistantLayout>;
  messages?: ClaudeMessage[];
}

const call = (name = 'AskUserQuestion', id = 'call') => ({ type: 'tool_use' as const, name, id });
const layout = (...tools: ReturnType<typeof call>[]) => assistantLayout(tools, false);
const question = layout(call());

const snapshot: Rows = {
  session: 's1',
  keys: ['u1', 'a1', 'u2', 'a2'],
  turns: [0, 2],
  layouts: new Map([[1, question]]),
};
const empty: Rows = { ...snapshot, keys: [], turns: [], layouts: new Map() };

function renderRecords(
  initialProps: Rows = empty, kind: 'question' | 'permission' | 'plan' = 'question',
  permission: Partial<PermissionRequest> = {},
) {
  const dialogs = {
    currentAskUserQuestionRequest: kind === 'question'
      ? { requestId: 'request', toolUseId: 'call', toolName: 'AskUserQuestion', questions: [] }
      : null,
    currentPermissionRequest: kind === 'permission'
      ? { channelId: 'p1', toolName: 'Bash', toolUseId: 'call', dialogToken: 'token', inputs: {}, ...permission } : null,
    currentPlanApprovalRequest: kind === 'plan'
      ? { requestId: 'p1', toolName: 'ExitPlanMode', toolUseId: 'call', dialogToken: 'token' } : null,
  };
  const { result, rerender } = renderHook(({ session, keys, turns, layouts, messages }) => ({
    journal: useRequestJournal(),
    records: useRequestRecords(session, keys, turns, layouts, messages),
  }), {
    initialProps,
    wrapper: ({ children }: { children: ReactNode }) => (
      <DialogContext.Provider value={dialogs as React.ContextType<typeof DialogContext>}>
        <RequestJournalProvider>{children}</RequestJournalProvider>
      </DialogContext.Provider>
    ),
  });
  const slot = (row: string, index?: number) => result.current.records.get(row)?.get(index ?? FALLBACK_SLOT);
  return {
    result, rerender,
    slot,
    labels: (row: string, index?: number) => slot(row, index)?.records.map(entry => entry.label),
    open(requestId: string, rows: Rows) {
      dialogs.currentAskUserQuestionRequest = { requestId, toolUseId: 'call', toolName: 'AskUserQuestion', questions: [] };
      rerender(rows);
    },
    decide(label: string, rows: Rows) {
      act(() => {
        result.current.journal.record(label);
        dialogs.currentAskUserQuestionRequest = null;
        dialogs.currentPermissionRequest = null;
        dialogs.currentPlanApprovalRequest = null;
        rerender(rows);
      });
    },
  };
}

describe('useRequestRecords', () => {
  it.each(['mount', 'before', 'during', 'after'])('restores a question in its own turn (%s)', timing => {
    const { slot, labels, rerender, decide } = renderRecords(timing === 'mount' ? snapshot : empty);
    if (timing === 'before') rerender(snapshot);
    if (timing === 'mount' || timing === 'before') expect(slot('a1', 0)?.pending).toBe(true);
    decide('Green', timing === 'after' ? empty : snapshot);
    if (timing === 'after') rerender(snapshot);
    expect(labels('a1', 0)).toEqual(['Green']);
    expect(slot('a1')).toBeUndefined();
  });

  it.each(['pending', 'answered'])('binds a %s question when its turn arrives in a later snapshot', timing => {
    const earlier = { ...empty, keys: ['u1', 'a1'], turns: [0] };
    const full = { ...snapshot, layouts: new Map([[3, question]]) };
    const { slot, rerender, labels, decide } = renderRecords(timing === 'pending' ? earlier : empty);
    if (timing === 'answered') decide('Green', empty);
    rerender(earlier);
    rerender(full);
    if (timing === 'pending') {
      expect(slot('a2', 0)?.pending).toBe(true);
      decide('Green', full);
    }
    expect(labels('a2', 0)).toEqual(['Green']);
    expect(slot('a1')).toBeUndefined();
    rerender({ ...full, keys: [...full.keys, 'u3', 'a3'], turns: [0, 2, 4], layouts: new Map([[5, question]]) });
    expect(slot('a3', 0)).toBeUndefined();
  });

  it('keeps unchanged call slots stable while streaming and clears them on session change', () => {
    const { result, rerender, decide } = renderRecords(snapshot);
    decide('Green', snapshot);
    const first = result.current.records;
    rerender({ ...snapshot, layouts: new Map([[1, layout(call(), call('Read', 'read-1'))]]) });
    expect(result.current.records).toBe(first);
    rerender({ ...snapshot, session: 's2' });
    expect(result.current.records.size).toBe(0);
  });

  it('resolves a restored dialog against the target session when switching directly to a multi-turn snapshot', () => {
    const { slot, open } = renderRecords(snapshot);
    open('second', { ...snapshot, session: 's2' });
    expect(slot('a1', 0)?.pending).toBe(true);
  });

  it('matches an answer when the snapshot has no preceding user prompt', () => {
    const promptless = { session: 's1', keys: ['a1'], turns: [], layouts: new Map([[0, question]]) };
    const { labels, decide } = renderRecords(promptless);
    decide('Green', promptless);
    expect(labels('a1', 0)).toEqual(['Green']);
  });

  it('assigns repeated IDs to successive groups as the call snapshots arrive', () => {
    const firstTurn = { session: 's1', keys: ['u1', 'a1'], turns: [0], layouts: new Map() };
    const { result, open, rerender, slot, labels, decide } = renderRecords(firstTurn);
    act(() => {
      result.current.journal.record('Green');
      open('second', firstTurn);
    });
    rerender(snapshot);
    expect(labels('a1', 0)).toEqual(['Green']);
    expect(slot('a1')?.pending).toBe(true);
    const both = { ...snapshot, layouts: new Map([[1, layout(call(), call('Read', 'other'), call())]]) };
    rerender(both);
    expect(slot('a1', 2)?.pending).toBe(true);
    expect(slot('a1')).toBeUndefined();
    decide('Orange', both);
    expect(labels('a1', 0)).toEqual(['Green']);
    expect(labels('a1', 2)).toEqual(['Orange']);
  });

  it('does not match a live dialog to a call from an earlier turn', () => {
    const { slot, labels, open, decide } = renderRecords(snapshot);
    decide('First', snapshot);
    open('second', snapshot);
    expect(slot('a2')?.pending).toBe(true);
    decide('Second', { ...snapshot, layouts: new Map([[1, question], [3, question]]) });
    expect(labels('a1', 0)).toEqual(['First']);
    expect(labels('a2', 0)).toEqual(['Second']);
  });

  it('keeps a second request on its original row until its own call arrives', () => {
    const rows = { ...snapshot, keys: ['u1', 'a1', 'a2'], turns: [0] };
    const { open, slot, labels, decide } = renderRecords(rows);
    decide('First', rows);
    open('second', rows);
    expect(slot('a2')?.pending).toBe(true);
    decide('Second', rows);
    expect(labels('a2')).toEqual(['Second']);
  });

  it('keeps an answer off an unrelated tool with the same ID', () => {
    const rows = { ...snapshot, layouts: new Map([[3, layout(call('Bash'))]]) };
    const { labels, decide } = renderRecords(rows);
    decide('Green', rows);
    expect(labels('a2')).toEqual(['Green']);
  });

  it('keeps the request in its own turn when a snapshot removes its original row', () => {
    const rows = { ...empty, keys: ['u1', 'placeholder'], turns: [0] };
    const { slot, labels, rerender, decide } = renderRecords(rows, 'permission');
    expect(slot('placeholder')?.pending).toBe(true);
    rerender(snapshot);
    expect(slot('u1')?.pending).toBe(true);
    decide('Allowed', snapshot);
    expect(labels('u1')).toEqual(['Allowed']);
    rerender({ ...snapshot, layouts: new Map([[1, layout(call('Bash'))]]) });
    expect(labels('a1', 0)).toEqual(['Allowed']);
    expect(slot('u1')).toBeUndefined();
  });

  it.each(['permission', 'plan'] as const)('moves a pending or answered %s beside a late tool call', kind => {
    const prompt = { ...empty, keys: ['u1'], turns: [0] };
    const { rerender, slot, labels, decide } = renderRecords(prompt, kind);
    expect(slot('u1')?.pending).toBe(true);
    const rows = { ...snapshot, layouts: new Map([[1, layout(call(kind === 'permission' ? 'Bash' : 'ExitPlanMode'))]]) };
    rerender(rows);
    expect(slot('a1', 0)?.pending).toBe(true);
    expect(slot('u1')).toBeUndefined();
    decide('Allowed', rows);
    expect(labels('a1', 0)).toEqual(['Allowed']);
  });

  it('splits Codex decisions at a visible assistant paragraph by matching Codex itemId', () => {
    // Full pipeline: allow cmd 1 -> deny cmd 2 -> visible assistant paragraph -> allow cmd 3.
    const messages: ClaudeMessage[] = [
      { type: 'user', content: 'check project' },
      {
        type: 'assistant',
        content: '',
        raw: {
          codexThreadId: 'thr-1',
          codexTurnId: 'turn-1',
          content: [
            { type: 'tool_use', id: 'cmd-1', name: 'bash', input: { command: 'npm test' } },
            { type: 'tool_use', id: 'cmd-2', name: 'bash', input: { command: 'rm -rf dist' } },
            { type: 'text', text: 'I stopped after the denied command and will try another check.' },
            { type: 'tool_use', id: 'cmd-3', name: 'bash', input: { command: 'git status' } },
          ],
        },
      },
    ];
    const keys = ['u1', 'a1'];
    const turns = [0];
    const timeline = activityTimeline(messages, 0, (msg) => {
      const blocks = Array.isArray((msg.raw as { content?: unknown[] } | undefined)?.content)
        ? (msg.raw as { content: never[] }).content
        : [];
      return assistantLayout(blocks, false);
    });

    const dialogs: {
      currentPermissionRequest: Record<string, unknown> | null;
      currentAskUserQuestionRequest: null;
      currentPlanApprovalRequest: null;
    } = {
      currentPermissionRequest: {
        channelId: 'c1',
        dialogToken: 'tok-1',
        toolName: 'item/commandExecution/requestApproval',
        toolUseId: 'cmd-1',
        codexMethod: 'item/commandExecution/requestApproval',
        inputs: { command: 'npm test' },
      },
      currentAskUserQuestionRequest: null,
      currentPlanApprovalRequest: null,
    };

    const rows: Rows = { session: 's-codex', keys, turns, layouts: timeline.layouts };
    const { result, rerender } = renderHook(
      (props: Rows) => ({
        journal: useRequestJournal(),
        records: useRequestRecords(props.session, props.keys, props.turns, props.layouts),
      }),
      {
        initialProps: rows,
        wrapper: ({ children }: { children: ReactNode }) => (
          <DialogContext.Provider value={dialogs as never}>
            <RequestJournalProvider>{children}</RequestJournalProvider>
          </DialogContext.Provider>
        ),
      },
    );

    const recordAndAdvance = (label: string, nextReq: Record<string, unknown> | null) => {
      act(() => {
        result.current.journal.record(label);
        dialogs.currentPermissionRequest = nextReq;
        rerender(rows);
      });
    };

    recordAndAdvance('Run command · Allow Once', {
      channelId: 'c2',
      dialogToken: 'tok-2',
      toolName: 'item/commandExecution/requestApproval',
      toolUseId: 'cmd-2',
      codexMethod: 'item/commandExecution/requestApproval',
      inputs: { command: 'rm -rf dist' },
    });
    recordAndAdvance('Run command · Deny', {
      channelId: 'c3',
      dialogToken: 'tok-3',
      toolName: 'item/commandExecution/requestApproval',
      toolUseId: 'cmd-3',
      codexMethod: 'item/commandExecution/requestApproval',
      inputs: { command: 'git status' },
    });
    recordAndAdvance('Run command · Allow Once', null);

    const a1Slots = result.current.records.get('a1');
    // Slot 0 is the ActivityGroup BEFORE the visible paragraph (cmd-1 + cmd-2).
    // Slot 3 is the ActivityGroup AFTER the visible paragraph (cmd-3).
    expect(a1Slots?.get(0)?.records.map((r) => r.label)).toEqual([
      'Run command · Allow Once',
      'Run command · Deny',
    ]);
    expect(a1Slots?.get(3)?.records.map((r) => r.label)).toEqual([
      'Run command · Allow Once',
    ]);
    expect(a1Slots?.get(FALLBACK_SLOT)).toBeUndefined();
  });

  it('keeps pending and completed requests in their own turn when a new codexTurnId starts with a hidden write_stdin row', () => {
    const messages: ClaudeMessage[] = [
      { type: 'user', content: 'first prompt' },
      {
        type: 'assistant',
        content: '',
        raw: {
          codexThreadId: 'thr-1',
          codexTurnId: 'turn-1',
          content: [{ type: 'tool_use', id: 'cmd-1', name: 'bash', input: { command: 'echo hi' } }],
        },
      },
      // New codexTurnId with NO intervening visible user row and a hidden write_stdin call.
      {
        type: 'assistant',
        content: '',
        raw: {
          codexThreadId: 'thr-1',
          codexTurnId: 'turn-2',
          content: [{ type: 'tool_use', id: 'stdin-1', name: 'write_stdin', input: { chars: '\n' } }],
        },
      },
    ];
    const keys = ['u1', 'a1', 'a2'];
    const turns = [0];
    const timeline = activityTimeline(messages, 0, (msg) => {
      const blocks = Array.isArray((msg.raw as { content?: unknown[] } | undefined)?.content)
        ? (msg.raw as { content: never[] }).content
        : [];
      return assistantLayout(blocks, false);
    });

    // a2 is hidden (groups: []) and NOT owned by turn-1's group via sourceIndexes.
    expect(timeline.layouts.get(2)?.groups.length).toBe(0);

    const rows: Rows = { session: 's-turn', keys, turns, layouts: timeline.layouts };
    const { slot, labels, decide } = renderRecords(rows, 'permission');

    // Pending request anchored on a2 must stay on a2, never moving into turn-1 (a1).
    expect(slot('a2')?.pending).toBe(true);
    expect(slot('a1')).toBeUndefined();
    expect(slot('a1', 0)).toBeUndefined();

    decide('Allowed', rows);
    expect(labels('a2')).toEqual(['Allowed']);
    expect(slot('a1')).toBeUndefined();
    expect(slot('a1', 0)).toBeUndefined();
  });

  it.each([undefined, 0])('preserves the visible boundary of a folded command with duration %s', durationMs => {
    const raw = { codexThreadId: 'thread', codexTurnId: 'turn' };
    const messages: ClaudeMessage[] = [
      { type: 'user', content: 'run commands' },
      { type: 'assistant', content: '', raw },
      { type: 'assistant', content: '', raw, durationMs },
    ];
    function rows(streamed: boolean): Rows {
      const { layouts } = activityTimeline(messages, 0, (_, index) => assistantLayout([
        call('bash', 'cmd-' + index),
        ...(streamed && index === 2 ? [{ type: 'text' as const, text: 'Later' }, call('bash', 'cmd-3')] : []),
      ], false));
      return { session: 's1', keys: ['u1', 'a1', 'a2'], turns: [0], layouts, messages };
    }
    const first = rows(false);
    const { slot, labels, decide, rerender } = renderRecords(first, 'permission', {
      toolName: 'item/permissions/requestApproval',
      codexOrigin: { threadId: 'thread', turnId: 'turn' },
    });
    expect(first.layouts.get(2)?.groups).toEqual([]);
    const owner = durationMs === undefined ? 'a1' : 'a2';
    const index = durationMs === undefined ? 0 : undefined;
    expect(slot(owner, index)?.pending).toBe(true);
    decide('Denied', first);
    rerender(rows(true));
    expect(labels(owner, index)).toEqual(['Denied']);
    expect(slot('a2', 2)).toBeUndefined();
  });

  it('projects fallback receipts from same-turn absorbed rows onto their owning group via sourceIndexes', () => {
    const messages: ClaudeMessage[] = [
      { type: 'user', content: 'run two commands' },
      {
        type: 'assistant',
        content: '',
        raw: {
          codexThreadId: 'thr-1',
          codexTurnId: 'turn-1',
          content: [{ type: 'tool_use', id: 'cmd-1', name: 'bash', input: { command: 'echo 1' } }],
        },
      },
      {
        type: 'assistant',
        content: '',
        raw: {
          codexThreadId: 'thr-1',
          codexTurnId: 'turn-1',
          content: [{ type: 'tool_use', id: 'cmd-2', name: 'bash', input: { command: 'echo 2' } }],
        },
      },
    ];
    const keys = ['u1', 'a1', 'a2'];
    const turns = [0];
    const timeline = activityTimeline(messages, 0, (msg) => {
      const blocks = Array.isArray((msg.raw as { content?: unknown[] } | undefined)?.content)
        ? (msg.raw as { content: never[] }).content
        : [];
      return assistantLayout(blocks, false);
    });

    // a2 was absorbed into a1's ActivityGroup via sourceIndexes: [1, 2].
    expect(timeline.layouts.get(2)?.groups.length).toBe(0);

    const rows: Rows = { session: 's-same', keys, turns, layouts: timeline.layouts };
    const { slot, labels, decide } = renderRecords(rows, 'permission');
    expect(slot('a1', 0)?.pending).toBe(true);
    decide('Allowed', rows);
    expect(labels('a1', 0)).toEqual(['Allowed']);
    expect(slot('a2')).toBeUndefined();
  });
});

describe('permissionReceipt security, scopes, i18n, and file details', () => {
  const createRealT = async () => {
    const instance = i18next.createInstance();
    await instance.init({
      lng: 'en',
      resources: { en: { translation: enLocale } },
    });
    return instance.t.bind(instance);
  };

  it('handles inherited Object.prototype tool names safely with real i18next', async () => {
    const t = await createRealT();
    for (const inherited of ['toString', 'constructor', 'valueOf', '__proto__']) {
      const title = formatPermissionToolName(inherited, t);
      expect(typeof title).toBe('string');
      expect(title).toBe(inherited);
      const receipt = buildPermissionReceipt({ toolName: inherited, inputs: {} }, 'Allow Once', t);
      expect(receipt.label).toBe(`${inherited} · Allow Once`);
      expect(typeof receipt.detail).toBe('string');
    }
    expect(formatPermissionToolName('item/commandExecution/requestApproval', t)).toBe('Run command');
    expect(formatPermissionToolName('item/fileChange/requestApproval', t)).toBe('Edit files');
    expect(formatPermissionToolName('item/permissions/requestApproval', t)).toBe('Additional permissions');
  });

  it('keeps sensitive command arguments and tokens out of denied receipts, expanded groups, and tooltips', async () => {
    const t = await createRealT();
    const secret = 'tok_live_SECRET_987654321';
    const r1 = buildPermissionReceipt(
      {
        toolName: 'item/commandExecution/requestApproval',
        codexMethod: 'item/commandExecution/requestApproval',
        inputs: { command: `curl -H "Authorization: Bearer ${secret}" https://api.example.com/private` },
      },
      'Deny',
      t,
      { granted: false },
    );
    const r2 = buildPermissionReceipt(
      {
        toolName: 'item/commandExecution/requestApproval',
        codexMethod: 'item/commandExecution/requestApproval',
        inputs: { command: `API_TOKEN=${secret} npm test` },
      },
      'Deny',
      t,
      { granted: false },
    );
    const r3 = buildPermissionReceipt(
      {
        toolName: 'item/commandExecution/requestApproval',
        codexMethod: 'item/commandExecution/requestApproval',
        inputs: { command: ['git', 'clone', `https://user:${secret}@example.com/repo.git`] },
      },
      'Allow Once',
      t,
      { granted: true },
    );

    expect(r1.target).toBe('curl');
    expect(r2.target).toBeUndefined();
    expect(r3.target).toBe('git');
    for (const receipt of [r1, r2, r3]) {
      expect(JSON.stringify(receipt)).not.toContain(secret);
    }

    // Verify rendered single receipt AND collapsed group contain zero secret text or tooltips.
    const toEntry = (id: string, formatted: ReturnType<typeof buildPermissionReceipt>): Receipt => ({
      id,
      kind: 'permission',
      toolName: 'item/commandExecution/requestApproval',
      ...formatted,
    });
    const { container: singleContainer } = render(
      <RequestRecords records={[toEntry('p1', r1)]} pending={false} />,
    );
    expect(singleContainer.textContent).not.toContain(secret);
    singleContainer.querySelectorAll('[title]').forEach((el) => {
      expect(el.getAttribute('title')).not.toContain(secret);
    });

    const { container: groupContainer } = render(
      <RequestRecords
        records={[toEntry('p1', r1), toEntry('p2', r2), toEntry('p3', r3)]}
        pending={false}
      />,
    );
    expect(groupContainer.textContent).not.toContain(secret);
    groupContainer.querySelectorAll('[title]').forEach((el) => {
      expect(el.getAttribute('title')).not.toContain(secret);
    });
  });

  it('matches displayed permission scopes to buildCodexPermissionApprovalResult without broadening grants', async () => {
    const t = await createRealT();

    // Only additionalPermissions: submission grants {}, so receipt must NOT claim network access.
    const additionalOnly = { additionalPermissions: { network: { enabled: true } } };
    expect(buildCodexPermissionApprovalResult(additionalOnly, 'turn')).toEqual({ permissions: {}, scope: 'turn' });
    const additionalReceipt = buildPermissionReceipt(
      {
        toolName: 'item/permissions/requestApproval',
        codexMethod: 'item/permissions/requestApproval',
        inputs: additionalOnly,
      },
      'Allow Once',
      t,
      { granted: true },
    );
    expect(additionalReceipt.target).toBeUndefined();
    expect(additionalReceipt.detail).not.toContain('network');

    // Only requested_permissions: submission grants fileSystem, so approved receipt shows it.
    const requestedSnake = { requested_permissions: { fileSystem: { write: ['/tmp'] } } };
    expect(buildCodexPermissionApprovalResult(requestedSnake, 'session')).toEqual({
      permissions: { fileSystem: { write: ['/tmp'] } },
      scope: 'session',
    });
    const approvedReceipt = buildPermissionReceipt(
      {
        toolName: 'item/permissions/requestApproval',
        codexMethod: 'item/permissions/requestApproval',
        inputs: requestedSnake,
      },
      'Allow for this session',
      t,
      { granted: true },
    );
    expect(approvedReceipt.target).toBe('File system (write)');

    // Denied request distinguishes requested scopes from submitted grants.
    const deniedReceipt = buildPermissionReceipt(
      {
        toolName: 'item/permissions/requestApproval',
        codexMethod: 'item/permissions/requestApproval',
        inputs: requestedSnake,
      },
      'Deny',
      t,
      { granted: false },
    );
    expect(deniedReceipt.target).toBe('Requested native permissions: File system (write)');
  });

  it('preserves rename destinations, distinguishing path tails, and keyboard-accessible file details', async () => {
    const t = await createRealT();
    const rename = buildPermissionReceipt(
      {
        toolName: 'item/fileChange/requestApproval',
        codexMethod: 'item/fileChange/requestApproval',
        inputs: {
          proposedChanges: [
            { path: 'src/old.ts', kind: { type: 'update', movePath: 'src/new.ts' } },
          ],
        },
      },
      'Allow Once',
      t,
    );
    expect(rename.target).toBe('src/old.ts → src/new.ts');
    expect(rename.detailItems).toEqual(['src/old.ts → src/new.ts']);

    const sharedPrefix = 'src/main/java/com/example/very/deeply/nested/module/configuration/directory';
    const longA = buildPermissionReceipt(
      {
        toolName: 'item/fileChange/requestApproval',
        codexMethod: 'item/fileChange/requestApproval',
        inputs: { proposedChanges: [{ path: `${sharedPrefix}/AlphaConfig.java` }] },
      },
      'Allow Once',
      t,
    );
    const longB = buildPermissionReceipt(
      {
        toolName: 'item/fileChange/requestApproval',
        codexMethod: 'item/fileChange/requestApproval',
        inputs: { proposedChanges: [{ path: `${sharedPrefix}/BetaConfig.java` }] },
      },
      'Allow Once',
      t,
    );
    expect(longA.target).not.toBe(longB.target);
    expect(longA.target).toContain('AlphaConfig.java');
    expect(longB.target).toContain('BetaConfig.java');

    const multi = buildPermissionReceipt(
      {
        toolName: 'item/fileChange/requestApproval',
        codexMethod: 'item/fileChange/requestApproval',
        inputs: {
          proposedChanges: [
            { path: `${sharedPrefix}/AlphaConfig.java` },
            { path: 'src/old.ts', kind: { type: 'update', movePath: 'src/new.ts' } },
          ],
        },
      },
      'Allow Once',
      t,
    );

    const makeEntry = (id: string, r: ReturnType<typeof buildPermissionReceipt>): Receipt => ({
      id,
      kind: 'permission',
      toolName: 'item/fileChange/requestApproval',
      ...r,
    });
    const { container } = render(
      <RequestRecords
        records={[makeEntry('f1', rename), makeEntry('f2', longA), makeEntry('f3', multi)]}
        pending={false}
      />,
    );
    // Multi-file and middle-truncated entries expose keyboard-focusable toggle buttons for full paths.
    const toggles = Array.from(container.querySelectorAll<HTMLButtonElement>('button.request-record-item-toggle'));
    expect(toggles.length).toBe(2);
    expect(toggles[1].getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggles[1]);
    expect(toggles[1].getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain(`${sharedPrefix}/AlphaConfig.java`);
    expect(container.textContent).toContain('src/old.ts → src/new.ts');
  });

  it('labels network allow and deny rule amendments from choice.decision accurately', async () => {
    const t = await createRealT();
    expect(resolveNativeDecisionReceipt({
      decision: {
        applyNetworkPolicyAmendment: {
          network_policy_amendment: { host: 'api.example.com', action: 'deny' },
        },
      },
    }, t)).toEqual({ label: 'Deny with this network rule', granted: false });

    expect(resolveNativeDecisionReceipt({
      decision: {
        applyNetworkPolicyAmendment: {
          network_policy_amendment: { host: 'api.example.com', action: 'allow' },
        },
      },
    }, t)).toEqual({ label: 'Allow with this network rule', granted: true });

    expect(resolveNativeDecisionReceipt({
      decision: {
        acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] },
      },
    }, t)).toEqual({ label: 'Allow with this command rule', granted: true });
  });
});

describe('RequestRecords grouping within a RequestSlot', () => {
  const makePerm = (i: number, tool = 'Run command', target = `cmd${i}`): Receipt => ({
    id: `permission:p-${i}`,
    kind: 'permission',
    toolName: 'item/commandExecution/requestApproval',
    label: `${tool} · Allow Once`,
    detail: `Permission Request · ${target} · Allow Once`,
    tool,
    target,
  });

  it('keeps runs shorter than PERMISSION_GROUP_THRESHOLD ungrouped and collapses 3+ into one row', () => {
    expect(PERMISSION_GROUP_THRESHOLD).toBe(3);
    const { container: two } = render(<RequestRecords records={[makePerm(1), makePerm(2)]} pending={false} />);
    expect(two.querySelectorAll('.request-records details')).toHaveLength(2);
    expect(two.querySelector('.request-record-group')).toBeNull();

    const forty: Receipt[] = [
      ...Array.from({ length: 28 }, (_, i) => makePerm(i + 1, 'Run command', 'mvn')),
      ...Array.from({ length: 12 }, (_, i) => makePerm(i + 29, 'Edit files', `src/file-${i + 1}.java`)),
    ];
    const { container: grouped, rerender } = render(<RequestRecords records={forty} pending={false} />);
    const details = grouped.querySelectorAll('.request-records details');
    expect(details).toHaveLength(1);
    expect(details[0].classList.contains('request-record-group')).toBe(true);
    expect(details[0].querySelector('summary')?.textContent).toContain('Run command ×28, Edit files ×12');
    expect(grouped.querySelectorAll('.request-record-item')).toHaveLength(40);

    // Group stays open as more decisions append.
    (details[0] as HTMLDetailsElement).open = true;
    rerender(<RequestRecords records={[...forty, makePerm(41, 'Run command', 'git')]} pending={false} />);
    const updated = grouped.querySelector('details.request-record-group') as HTMLDetailsElement;
    expect(updated).toBe(details[0]);
    expect(updated.open).toBe(true);
    expect(screen.getByText(/Run command ×29, Edit files ×12/)).toBeTruthy();
  });

  it('caps category breakdown at three categories', () => {
    expect(buildPermissionGroupBreakdown([
      { label: 'A', tool: 'A' },
      { label: 'B', tool: 'B' },
      { label: 'C', tool: 'C' },
      { label: 'D', tool: 'D' },
      { label: 'A', tool: 'A' },
    ])).toBe('A ×2, B ×1, …');
  });
});

describe('Native Codex decision receipts in RequestJournal', () => {
  const codexMessage = (threadId: string, turnId: string) => ({
    type: 'assistant',
    raw: { codexThreadId: threadId, codexTurnId: turnId },
  } as ClaudeMessage);
  const rows: Rows = {
    session: 'session:codex:thread-1',
    keys: ['u1', 'a1', 'u2', 'a2'],
    turns: [0, 2],
    layouts: new Map([
      [1, layout(call('Edit', 'fc-item-1'), call('Edit', 'fc-item-2'))],
      [3, assistantLayout([call('file_change', 'fc-item-1')], false, 'codex')],
    ]),
    messages: [{} as ClaudeMessage, codexMessage('thread-1', 'turn-1'),
      {} as ClaudeMessage, codexMessage('thread-1', 'turn-2')],
  };
  const restoring: Rows = { ...empty, session: 'boundary:codex:' };

  function mount(initialProps: Rows = rows, initialProvider = 'codex') {
    let provider = initialProvider;
    const hook = renderHook(
      (props: Rows) => useRequestRecords(props.session, props.keys, props.turns, props.layouts, props.messages),
      {
        initialProps,
        wrapper: ({ children }: { children: ReactNode }) => (
          <RequestJournalProvider provider={provider}>{children}</RequestJournalProvider>
        ),
      },
    );
    return { ...hook, restore: () => { provider = 'codex'; hook.rerender(rows); } };
  }

  function emitNativeDecision(overrides: Record<string, unknown> = {}) {
    window.dispatchEvent(new CustomEvent('codex-runtime-event', {
      detail: {
        kind: 'interactionDecisionRecorded',
        rootThreadId: 'thread-1',
        threadId: 'thread-1',
        turnId: 'turn-1',
        itemId: 'fc-item-1',
        interactionKey: 'native-fc-key',
        deliverySequence: 1,
        decision: 'accept',
        payload: {
          method: 'item/fileChange/requestApproval',
          params: {
            proposedChanges: [
              { path: 'src/a.ts', kind: 'update' },
              { path: 'src/b.ts', kind: 'add' },
            ],
          },
        },
        ...overrides,
      },
    }));
  }

  it.each(['before', 'same batch', 'after', 'before provider'])(
    'matches the original call when a receipt arrives %s transcript restoration', timing => {
      const { result, restore } = mount(timing === 'after' ? rows : restoring,
        timing === 'before provider' ? 'claude' : 'codex');
      act(() => {
        emitNativeDecision();
        if (timing === 'same batch') restore();
      });
      if (timing.startsWith('before')) {
        expect(result.current.size).toBe(0);
        restore();
      }
      expect([...result.current.keys()]).toEqual(['a1']);
      expect(result.current.get('a1')?.get(0)?.records[0].target).toBe('src/a.ts (+1)');
    },
  );

  it.each([
    { rootThreadId: 'other' }, { threadId: 'other' }, { turnId: 'other' }, { itemId: 'other' },
    { threadId: null }, { turnId: null }, { itemId: null },
  ])('never falls back to an unrelated row for %o', overrides => {
    const { result } = mount();
    act(() => { emitNativeDecision(overrides); });
    expect(result.current.size).toBe(0);
  });

  it('does not let a foreign root consume a delivery with the same key', () => {
    const { result } = mount();
    act(() => {
      emitNativeDecision({ rootThreadId: 'other', decision: 'decline' });
      emitNativeDecision();
    });
    expect(result.current.get('a1')?.get(0)?.records.map(receipt => receipt.outcome)).toEqual([undefined]);
  });

  it('waits for a child call within its own root and hides it when the session changes', () => {
    const { result, rerender } = mount();
    act(() => { emitNativeDecision({ threadId: 'child' }); });
    expect(result.current.size).toBe(0);
    const child = { ...rows, messages: [{} as ClaudeMessage, codexMessage('child', 'turn-1')] };
    rerender(child);
    expect(result.current.get('a1')?.get(0)?.records).toHaveLength(1);
    rerender(rows);
    expect(result.current.size).toBe(0);
    rerender({ ...child, session: 'session:codex:other' });
    expect(result.current.size).toBe(0);
  });

  it('clears delivered decisions even if the next transcript reuses the same IDs', () => {
    const { result } = mount();
    act(() => { emitNativeDecision(); });
    expect(result.current.get('a1')?.get(0)?.records).toHaveLength(1);
    act(() => { advanceTranscriptIdentity(); });
    expect(result.current.size).toBe(0);
    act(() => {
      advanceTranscriptIdentity();
      emitNativeDecision({ decision: 'decline' });
    });
    expect(result.current.get('a1')?.get(0)?.records.map(receipt => receipt.outcome)).toEqual(['denied']);
  });

  it.each(['decline', 'cancel'])('waits for the delivered web review outcome (%s)', decision => {
    const { result, decide, slot } = renderRecords(rows, 'permission', {
      provider: 'codex',
      toolName: 'item/fileChange/requestApproval',
      codexMethod: 'item/fileChange/requestApproval',
      codexInteractionKey: 'native-fc-key',
      codexOrigin: { threadId: 'thread-1', turnId: 'turn-1' },
      toolUseId: 'fc-item-1',
    });
    decide('Allowed', rows);
    expect(result.current.records.size).toBe(0);
    act(() => { emitNativeDecision({ decision }); });
    expect(slot('a1', 0)?.records.map(receipt => receipt.outcome)).toEqual([
      decision === 'cancel' ? 'cancelled' : 'denied',
    ]);
  });

  it('records settled native diff decisions once on the matching fileChange tool block without opening a dialog', () => {
    const { result } = mount();
    act(() => {
      emitNativeDecision({ rootThreadId: undefined });
      // Duplicate event for same key + deliverySequence must be deduplicated.
      emitNativeDecision({ rootThreadId: undefined });
    });

    const slot = result.current.get('a1')?.get(0);
    expect(slot?.pending).toBe(false);
    expect(slot?.records).toHaveLength(1);
    expect(slot?.records[0].target).toBe('src/a.ts (+1)');
    expect(slot?.records[0].detailItems).toEqual(['src/a.ts', 'src/b.ts']);

    // Timed-out native decision on the second fileChange item records with timedOut outcome.
    act(() => {
      emitNativeDecision({ itemId: 'fc-item-2', deliverySequence: 2, decision: 'decline', timedOut: true });
    });
    const updatedSlot = result.current.get('a1')?.get(0);
    expect(updatedSlot?.records).toHaveLength(2);
    expect(updatedSlot?.records[1].outcome).toBe('timedOut');
  });
});
