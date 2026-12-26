import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { DialogContext } from '../contexts/DialogContext';
import { assistantLayout, type AssistantLayout } from './MessageItem/activityTimeline';
import { FALLBACK_SLOT, RequestJournalProvider, useRequestJournal, useRequestRecords } from './RequestJournal';

interface Rows {
  session: string;
  keys: string[];
  turns: number[];
  layouts: Map<number, AssistantLayout>;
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

function renderRecords(initialProps: Rows = empty, kind: 'question' | 'permission' | 'plan' = 'question') {
  const dialogs = {
    currentAskUserQuestionRequest: kind === 'question'
      ? { requestId: 'request', toolUseId: 'call', toolName: 'AskUserQuestion', questions: [] }
      : null,
    currentPermissionRequest: kind === 'permission'
      ? { channelId: 'p1', toolName: 'Bash', toolUseId: 'call', dialogToken: 'token', inputs: {} } : null,
    currentPlanApprovalRequest: kind === 'plan'
      ? { requestId: 'p1', toolName: 'ExitPlanMode', toolUseId: 'call', dialogToken: 'token' } : null,
  };
  const { result, rerender } = renderHook(({ session, keys, turns, layouts }) => ({
    journal: useRequestJournal(),
    records: useRequestRecords(session, keys, turns, layouts),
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
});
