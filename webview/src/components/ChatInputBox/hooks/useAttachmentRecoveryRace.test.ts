import { createElement, useLayoutEffect, useState, type ReactNode } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import type { Attachment } from '../types.js';
import {
  ATTACHMENTS_DRAFT_KEY, captureRecoveryAttachments, RecoveredAttachments, useAttachmentPersistence,
} from './useAttachmentPersistence.js';
import { useDraftImageQueue } from './useDraftImageQueue.js';

afterEach(() => {
  cleanup();
  sessionStorage.removeItem(ATTACHMENTS_DRAFT_KEY);
});

it('keeps a paste published after recovery capture but before the restore effect', async () => {
  sessionStorage.removeItem(ATTACHMENTS_DRAFT_KEY);
  const saved: Attachment = { id: 'saved', fileName: 'old.png', mediaType: 'image/png', data: 'b2xk' };
  const pasted: Attachment = { id: 'pasted', fileName: 'new.png', mediaType: 'image/png', data: 'bmV3' };

  let handOff!: (value: { current: Attachment[] }) => void;
  function Wrapper({ children }: { children: ReactNode }) {
    const [recovered, setRecovered] = useState<{ current: Attachment[] | undefined }>({ current: undefined });
    useLayoutEffect(() => { handOff = setRecovered; }, []);
    return createElement(RecoveredAttachments.Provider, { value: recovered }, children);
  }

  const { result } = renderHook(() => {
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    useAttachmentPersistence({ attachments, isControlled: false, onRestore: setAttachments });
    const queue = useDraftImageQueue('same-session', setAttachments);
    return { attachments, ...queue };
  }, { wrapper: Wrapper });

  await act(async () => {
    const live = captureRecoveryAttachments();
    expect(live).toEqual([]);
    handOff({ current: [...live!, saved] });
    result.current.queuePastedImage(async () => pasted, 'dom-paste');
    // Drain the paste queue's promise chain inside this same React batch.
    await new Promise<void>(resolve => setTimeout(resolve, 0));
  });

  expect(result.current.hasPendingImagePastes()).toBe(false);
  expect(result.current.attachments).toHaveLength(2);
  expect(result.current.attachments).toEqual(expect.arrayContaining([saved, pasted]));
  expect(captureRecoveryAttachments()).toEqual(result.current.attachments);
  expect(JSON.parse(sessionStorage.getItem(ATTACHMENTS_DRAFT_KEY)!)).toEqual(result.current.attachments);
});

it('does not restore a removed image or duplicate IDs during a late merge', () => {
  const saved: Attachment = { id: 'saved', fileName: 'saved.png', mediaType: 'image/png', data: 'b2xk' };
  const removed = { ...saved, id: 'removed' };
  const kept = { ...saved, id: 'kept' };
  const handoff = { current: undefined as Attachment[] | undefined, capturedIds: new Set(['removed', 'kept']) };
  const { result, rerender } = renderHook(() => {
    const [attachments, setAttachments] = useState<Attachment[]>([]);
    useAttachmentPersistence({ attachments, isControlled: false, onRestore: setAttachments });
    return { attachments, setAttachments };
  }, { wrapper: ({ children }) => createElement(RecoveredAttachments.Provider, { value: { ...handoff } }, children) });

  act(() => result.current.setAttachments([removed, kept]));
  handoff.current = [removed, kept, saved, { ...saved, fileName: 'duplicate.png' }];
  act(() => {
    result.current.setAttachments([kept]);
    rerender();
  });
  expect(result.current.attachments).toEqual([kept, saved]);
  expect(JSON.parse(sessionStorage.getItem(ATTACHMENTS_DRAFT_KEY)!)).toEqual([kept, saved]);
});
