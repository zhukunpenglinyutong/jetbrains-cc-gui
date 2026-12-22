import { act, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { describe, expect, it } from 'vitest';
import { DialogContext } from '../contexts/DialogContext';
import type { AskUserQuestionRequest } from './AskUserQuestionDialog';
import { questionSlotKey, RequestJournalProvider, useRequestJournal, useRequestRecords } from './RequestJournal';

const snapshot = {
  session: 's1',
  keys: ['u1', 'a1', 'u2', 'a2'],
  turns: [0, 2],
  questions: [{ id: 'call', row: 1, blockIndex: 0 }],
};
const empty: typeof snapshot = { ...snapshot, keys: [], turns: [], questions: [] };

function renderRecords(initialProps = empty) {
  let question: AskUserQuestionRequest | null = {
    requestId: 'request', toolUseId: 'call', toolName: 'AskUserQuestion', questions: [],
  };
  const { result, rerender } = renderHook(({ session, keys, turns, questions }) => ({
    journal: useRequestJournal(),
    records: useRequestRecords(session, keys, turns, questions),
  }), {
    initialProps,
    wrapper: ({ children }: { children: ReactNode }) => (
      <DialogContext.Provider value={{ currentAskUserQuestionRequest: question } as React.ContextType<typeof DialogContext>}>
        <RequestJournalProvider>{children}</RequestJournalProvider>
      </DialogContext.Provider>
    ),
  });
  return {
    result, rerender,
    open(requestId: string, rows: typeof snapshot) {
      question = { requestId, toolUseId: 'call', toolName: 'AskUserQuestion', questions: [] };
      rerender(rows);
    },
    answer(rows: typeof snapshot) {
      act(() => {
        result.current.journal.record('Green');
        question = null;
        rerender(rows);
      });
    },
  };
}

describe('useRequestRecords', () => {
  it.each(['mount', 'before', 'during', 'after'])('restores a question in its own turn (%s)', timing => {
    const { result, rerender, answer } = renderRecords(timing === 'mount' ? snapshot : empty);
    if (timing === 'before') rerender(snapshot);
    if (timing === 'mount' || timing === 'before') expect(result.current.records.pendingAt).toBe('a1');
    answer(timing === 'after' ? empty : snapshot);
    if (timing === 'after') rerender(snapshot);

    const { questionRecords, records } = result.current.records;
    expect(questionRecords.get(questionSlotKey('a1', 0))?.label).toBe('Green');
    expect(records.size).toBe(0);
  });

  it('keeps unchanged call slots stable while streaming and clears them on session change', () => {
    const { result, rerender, answer } = renderRecords();
    answer(empty);
    rerender(snapshot);
    const { questionRecords: firstQuestions, records: firstRecords } = result.current.records;
    rerender({ ...snapshot, questions: [...snapshot.questions] });
    expect(result.current.records.questionRecords).toBe(firstQuestions);
    expect(result.current.records.records).toBe(firstRecords);
    rerender({ ...snapshot, session: 's2' });
    expect(result.current.records.questionRecords.size).toBe(0);
  });

  it('resolves a restored dialog against the target session when switching directly to a multi-turn snapshot', () => {
    const { result, open } = renderRecords(snapshot);
    act(() => open('second', { ...snapshot, session: 's2' }));
    expect(result.current.records.pendingAt).toBe('a1');
  });

  it('matches an answer when the snapshot has no preceding user prompt', () => {
    const promptless = { session: 's1', keys: ['a1'], turns: [], questions: [{ id: 'call', row: 0, blockIndex: 0 }] };
    const { result, answer } = renderRecords(promptless);
    answer(promptless);
    expect(result.current.records.questionRecords.get(questionSlotKey('a1', 0))?.label).toBe('Green');
    expect(result.current.records.records.size).toBe(0);
  });

  it('keeps a pending dialog on its original row when an earlier call slot arrives', () => {
    const firstTurn = { session: 's1', keys: ['u1', 'a1'], turns: [0], questions: [] };
    const { result, open, rerender } = renderRecords(firstTurn);
    act(() => {
      result.current.journal.record('Green');
      open('second', firstTurn);
    });
    expect(result.current.records.pendingAt).toBe('a1');
    rerender(snapshot);
    expect(result.current.records.pendingAt).toBe('a1');
    expect(result.current.records.questionRecords.get(questionSlotKey('a1', 0))?.label).toBe('Green');
    expect(result.current.records.records.size).toBe(0);
  });
});
