import { act, renderHook } from '@testing-library/react';
import { useState } from 'react';
import type { MutableRefObject } from 'react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeQuoteToken, pruneQuoteRegistry, registerQuote } from '../../../components/ChatInputBox/utils/quoteRegistry';
import { useMessageQueue } from '../../useMessageQueue';
import { registerSteerCallbacks, STEER_TTL_MS } from '../registerCallbacks/steerCallbacks';
import type { SteerFoldedInfo, SteerQueueApi, SteerSenderApi } from '../registerCallbacks/steerCallbacks';
import type { ClaudeMessage } from '../../../types';

const t = ((key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key) as TFunction;

const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value });

interface Harness {
  queue: ReturnType<typeof useMessageQueue>;
  messages: ClaudeMessage[];
  addToast: ReturnType<typeof vi.fn>;
  folded: SteerFoldedInfo[];
  steer: ReturnType<typeof registerSteerCallbacks>;
  sender: SteerSenderApi & { steerMessage: ReturnType<typeof vi.fn> };
  /** Live provider ref; tests may switch the tab mid-flight. */
  providerRef: MutableRefObject<string>;
}

/**
 * Render the real queue hook plus the steer state machine. The state machine is
 * registered once, like `registerWindowCallbacks` does on mount, so its attempt
 * map survives re-renders; the queue API and sender reach it through refs.
 */
function renderSteer(options: {
  steerOutcome?: 'started' | 'blocked' | 'handled';
  sessionId?: string | null;
  translate?: TFunction;
  /**
   * Provider the steer runs under. A confirmed fold retires the queue row
   * under every provider (the transcript carries the badge); the provider
   * still decides the UNCONFIRMED backstops: Codex keeps those rows, Claude
   * drops them with its original behaviour.
   */
  provider?: string;
} = {}) {
  const addToast = vi.fn();
  const folded: SteerFoldedInfo[] = [];
  const queueRef = ref<SteerQueueApi | null>(null);
  const senderRef = ref<SteerSenderApi | null>(null);
  const sessionRef = ref<string | null>(options.sessionId === undefined ? 'session-a' : options.sessionId);
  const providerRef = ref<string>(options.provider ?? 'claude');

  const hook = renderHook(() => {
    const [messages, setMessages] = useState<ClaudeMessage[]>([]);
    const [loading, setLoading] = useState(true);
    const queue = useMessageQueue({ isLoading: loading, onExecute: () => 'started' });
    return { queue, messages, setMessages, setLoading };
  });

  // The queue API is stable across renders (its methods read the live ref).
  queueRef.current = hook.result.current.queue;

  const sender: Harness['sender'] = {
    steerMessage: vi.fn(() => options.steerOutcome ?? 'started'),
  };
  senderRef.current = sender;

  const steer = registerSteerCallbacks({
    addToast,
    setMessages: hook.result.current.setMessages,
    currentSessionIdRef: sessionRef,
    currentProviderRef: providerRef,
    steerTurnRef: ref({ threadId: 'session-a', turnId: 'turn', runtimeSessionEpoch: 'epoch' }),
    steerQueueRef: queueRef,
    steerSenderRef: senderRef,
    onSteerFolded: info => folded.push(info),
  }, ref(options.translate ?? t));

  const harness: Harness = {
    queue: hook.result.current.queue,
    messages: hook.result.current.messages,
    addToast,
    folded,
    steer,
    sender,
    providerRef,
  };
  return { harness, hook };
}

const receipt = (payload: Record<string, unknown>) => {
  act(() => { window.onSteerReceipt?.(JSON.stringify({
    threadId: 'session-a', turnId: 'turn', runtimeSessionEpoch: 'epoch', ...payload,
  })); });
};

const statusOf = (queue: ReturnType<typeof useMessageQueue>, id: string) =>
  queue.queue.find(item => item.id === id)?.status;

beforeEach(() => {
  vi.useFakeTimers();
  window.sendToJava = vi.fn();
});

afterEach(() => {
  vi.useRealTimers();
  delete window.onSteerReceipt;
  vi.clearAllMocks();
});

describe('steerCallbacks state machine', () => {
  it('steers with a fresh attempt id and keeps the row visible as steering', () => {
    const { harness, hook } = renderSteer();
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('use the other file'); });
    const before = hook.result.current.queue.queue[0];

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('started'); });

    const row = hook.result.current.queue.queue.find(item => item.id === id)!;
    expect(row.status).toBe('steering');
    // Rows stay visible: nothing is hidden from the list.
    expect(hook.result.current.queue.queue).toHaveLength(1);
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;
    expect(steerId).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    // The optimistic bubble is inserted under the same attempt id.
    expect(hook.result.current.messages).toHaveLength(1);
    expect(hook.result.current.messages[0]).toMatchObject({
      type: 'user', content: 'use the other file', steerPending: true, steerId,
    });
    expect(before.id).toBe(id);
  });

  it('does not arm a new recovery timer after a synchronous terminal receipt', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('fast'); });
    const id = hook.result.current.queue.queue[0].id;
    harness.sender.steerMessage.mockImplementationOnce((_item, payload) => {
      window.onSteerReceipt?.(JSON.stringify({ steerId: payload.steerId, sessionId: 'session-a', status: 'folded' }));
      return 'started';
    });
    const initialTimers = vi.getTimerCount();
    act(() => { harness.steer.handleSteerFromQueue(id); });
    expect(vi.getTimerCount()).toBe(initialTimers);
    expect(hook.result.current.queue.queue).toHaveLength(0);
  });

  it('R1-3: an accepted receipt keeps the row steering and settles once at the TTL', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('accepted row'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'accepted' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    expect(hook.result.current.messages[0].steerPending).toBe(true);

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    // Delivered, not requeued: the CLI may still hold the message.
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.messages).toHaveLength(1);
    expect(harness.folded).toHaveLength(0);

    // A second TTL/stream-end cannot rewrite a settled row.
    act(() => { harness.steer.settleUnsettledAtStreamEnd(); });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
  });

  it('R1-1: a late undelivered overrides a TTL-settled steered row and never requeues', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('undelivered row'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'cancelled' });

    // Visible but settled: never auto-sent (design 2.4).
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-failed');
    expect(hook.result.current.messages).toHaveLength(0);
    expect(harness.addToast).toHaveBeenCalledWith(expect.any(String), 'warning');
    // A duplicate terminal receipt does not rewrite the row a second time.
    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'cancelled' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-failed');
  });

  it('keeps uncertain delivery neutral and accepts only one later confirmation', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('continue'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;
    receipt({ steerId, status: 'undelivered', reason: 'cancel_refused_disposed' });
    expect(hook.result.current.messages[0].steerUnconfirmed).toBe(true);
    // Unknown delivery: never auto-sent, but kept so the user can send it again.
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-failed');
    receipt({ steerId, status: 'undelivered', reason: 'deferred_to_next_turn' });
    receipt({ steerId, status: 'folded' });
    receipt({ steerId, status: 'rejected' });
    expect(hook.result.current.messages[0]).toMatchObject({ steerDeferred: true, steerUnconfirmed: false });
    // A later confirmation retires the copy.
    expect(hook.result.current.queue.queue).toHaveLength(0);
    expect(harness.folded).toHaveLength(0);
    expect(harness.addToast).not.toHaveBeenCalled();
  });

  it('keeps an uncertain steer in its queue position', () => {
    const { harness, hook } = renderSteer();
    act(() => {
      hook.result.current.queue.enqueue('first');
      hook.result.current.queue.enqueue('steered');
      hook.result.current.queue.enqueue('last');
    });
    const id = hook.result.current.queue.queue[1].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;
    receipt({ steerId, status: 'undelivered', reason: 'cancel_refused_disposed' });
    expect(hook.result.current.queue.queue.map(item => item.content)).toEqual(['first', 'steered', 'last']);
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-failed');
  });

  it('R2-1: reject, steer again, reject again leaves the row queued and steerable', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('rejected twice'); });
    const id = hook.result.current.queue.queue[0].id;

    act(() => { harness.steer.handleSteerFromQueue(id); });
    const firstSteerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;
    receipt({ steerId: firstSteerId, sessionId: 'session-a', status: 'rejected', reason: 'message_too_large' });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.messages).toHaveLength(0);

    // Second attempt: a new attempt id, so the first rejection cannot swallow it.
    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('started'); });
    const secondSteerId = harness.sender.steerMessage.mock.calls[1][1].steerId as string;
    expect(secondSteerId).not.toBe(firstSteerId);
    receipt({ steerId: secondSteerId, sessionId: 'session-a', status: 'rejected', reason: 'message_too_large' });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    // Still steerable a third time instead of being stuck in `steering`.
    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('started'); });
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
  });

  it('settles a folded steer once and reports atResult to the streaming layer', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('folded row'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'folded', atResult: true, rowUuid: 'row-1' });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.messages[0].steerPending).toBe(false);
    expect(harness.folded).toEqual([{ steerId, atResult: true, rowUuid: 'row-1' }]);

    // A second fold for the same attempt does not re-run the notification.
    receipt({ steerId, sessionId: 'session-a', status: 'folded', atResult: true });
    expect(harness.folded).toHaveLength(1);
    // The TTL was cleared: nothing changes later.
    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(harness.folded).toHaveLength(1);
  });

  it('LOW-1: a rejected receipt after the TTL backstop still puts the row back', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('late reject'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'runtime_closed' });

    // The recovery copy survived the backstop, so the message is not lost.
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue.map(item => item.content)).toEqual(['late reject']);
    expect(hook.result.current.messages).toHaveLength(0);
  });

  it('R1: a rejection after the 60 s UI backstop is still delivered and restores the row', () => {
    // Java times out its original future after 10 s and maps it to an
    // unconfirmed accept. The UI then clears the pending badge at 60 s / turn
    // end. A daemon reject can still arrive after both: the webview must
    // preserve that late reply, restore the queue item and clear the bubble.
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('late reject after timeout'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    // Java delivered the unconfirmed accept, then the UI backstop fired.
    receipt({ steerId, sessionId: 'session-a', status: 'accepted' });
    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(hook.result.current.queue.queue).toHaveLength(0);

    // The daemon finished attachment processing and rejects the insertion.
    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'no_active_turn' });

    expect(hook.result.current.queue.queue.map(item => item.content)).toEqual(['late reject after timeout']);
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.messages).toHaveLength(0);
    expect(harness.addToast).toHaveBeenCalledWith(expect.any(String), 'warning');
  });

  it('C4: the TTL backstop marks the bubble unconfirmed, not inserted', () => {
    // A 60 s tool call is enough to fire the backstop; the CLI may never have
    // taken the steer, so the badge must not claim it was inserted.
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('backstop row'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });

    const bubble = hook.result.current.messages[0];
    expect(bubble.steerPending).toBe(false);
    expect(bubble.steerUnconfirmed).toBe(true);

    // A real fold is the confirmation and clears the neutral flag.
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;
    receipt({ steerId, sessionId: 'session-a', status: 'folded' });
    expect(hook.result.current.messages[0].steerUnconfirmed).toBe(false);
  });

  it('C6: the bubble expands quote tokens and renders image attachments', () => {
    const { harness, hook } = renderSteer();
    let id = '';
    act(() => {
      id = hook.result.current.queue.enqueue('look at this ' + makeQuoteToken(registerQuote('quoted text')), [
        { id: 'att-1', fileName: 'a.png', mediaType: 'image/png', data: 'AAAA' },
      ] as any);
    });

    pruneQuoteRegistry(new Set());
    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('started'); });

    const bubble = hook.result.current.messages[0];
    expect(bubble.content).toBe('look at this > quoted text');
    const raw = bubble.raw as any;
    expect(Array.isArray(raw?.message?.content)).toBe(true);
    expect(raw.message.content[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
    });
  });

  it('ignores receipts for another session and keeps the attempt pending', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('other session'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-b', status: 'rejected', reason: 'runtime_closed' });

    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    expect(hook.result.current.messages).toHaveLength(1);
  });

  it('settles every unsettled attempt as steered when the turn ends', () => {
    const { harness, hook } = renderSteer();
    act(() => {
      hook.result.current.queue.enqueue('first steer');
      hook.result.current.queue.enqueue('second steer');
    });
    const [first, second] = hook.result.current.queue.queue;
    act(() => { harness.steer.handleSteerFromQueue(first.id); });
    act(() => { harness.steer.handleSteerFromQueue(second.id); });

    act(() => { harness.steer.settleUnsettledAtStreamEnd(); });

    expect(statusOf(hook.result.current.queue, first.id)).toBeUndefined();
    expect(statusOf(hook.result.current.queue, second.id)).toBeUndefined();
    // Both delivered rows are removed from the queue.
    expect(hook.result.current.queue.queue).toHaveLength(0);
  });

  it('reports an unsettled steer only while it is still steering', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('in flight'); });
    const id = hook.result.current.queue.queue[0].id;

    // Nothing in flight yet: the queue may dispatch normally.
    expect(harness.steer.hasUnsettledSteers()).toBe(false);

    act(() => { harness.steer.handleSteerFromQueue(id); });
    expect(harness.steer.hasUnsettledSteers()).toBe(true);
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    // A fold settles it: no longer blocks the next dispatch.
    receipt({ steerId, sessionId: 'session-a', status: 'folded' });
    expect(harness.steer.hasUnsettledSteers()).toBe(false);
  });

  it('does not treat steered or steered-failed attempts as unsettled', () => {
    const { harness, hook } = renderSteer();
    act(() => {
      hook.result.current.queue.enqueue('settled by ttl');
      hook.result.current.queue.enqueue('settled by undelivered');
    });
    const [ttlRow, undeliveredRow] = hook.result.current.queue.queue;
    act(() => { harness.steer.handleSteerFromQueue(ttlRow.id); });
    act(() => { harness.steer.handleSteerFromQueue(undeliveredRow.id); });
    const undeliveredSteerId = harness.sender.steerMessage.mock.calls[1][1].steerId as string;

    // The TTL settles both as delivered → nothing is unsettled any more.
    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(statusOf(hook.result.current.queue, ttlRow.id)).toBeUndefined();
    expect(harness.steer.hasUnsettledSteers()).toBe(false);

    // A late authoritative undelivered overrides one row as failed, still settled.
    receipt({ steerId: undeliveredSteerId, sessionId: 'session-a', status: 'undelivered', reason: 'cancelled' });
    expect(statusOf(hook.result.current.queue, undeliveredRow.id)).toBe('steered-failed');
    expect(harness.steer.hasUnsettledSteers()).toBe(false);
  });

  it('never hands a steering, steered or steered-failed row to the idle dispatcher', () => {
    const onExecute = vi.fn(() => 'started' as const);
    const hook = renderHook(() => {
      const [loading, setLoading] = useState(true);
      const queue = useMessageQueue({ isLoading: loading, onExecute });
      return { queue, setLoading };
    });

    let ids: string[] = [];
    act(() => {
      ids = [
        hook.result.current.queue.enqueue('steering'),
        hook.result.current.queue.enqueue('steered'),
        hook.result.current.queue.enqueue('failed'),
        hook.result.current.queue.enqueue('queued'),
      ];
    });
    act(() => {
      hook.result.current.queue.markSteering(ids[0]);
      hook.result.current.queue.removeSteeredRow(ids[1]);
      hook.result.current.queue.markSteeredFailed(ids[2]);
    });
    act(() => { hook.result.current.setLoading(false); });

    expect(onExecute).toHaveBeenCalledExactlyOnceWith('queued', undefined, {});
    // A delivered steer leaves the queue and is never dispatched.
    expect(hook.result.current.queue.queue.map(item => item.content)).toEqual([
      'steering', 'failed',
    ]);
  });

  it('gives every steered row its own steering state', () => {
    // Three messages steered into the same turn: each row carries its own
    // state, so the last one never hides the first.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let ids: string[] = [];
    act(() => {
      ids = [
        hook.result.current.queue.enqueue('first'),
        hook.result.current.queue.enqueue('second'),
        hook.result.current.queue.enqueue('third'),
      ];
    });
    act(() => {
      for (const id of ids) expect(harness.steer.handleSteerFromQueue(id)).toBe('started');
    });

    // Every row is in flight on its own, and every bubble carries its own id.
    expect(hook.result.current.queue.queue.map(item => item.status)).toEqual([
      'steering', 'steering', 'steering',
    ]);
    expect(hook.result.current.messages).toHaveLength(3);
    const steerIds = harness.sender.steerMessage.mock.calls.map(call => (call[1] as { steerId: string }).steerId);
    expect(new Set(steerIds).size).toBe(3);
  });

  it('settles each steered row on its own receipt', () => {
    // A fold for the second row must not settle the first or the third.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let ids: string[] = [];
    act(() => {
      ids = [
        hook.result.current.queue.enqueue('first'),
        hook.result.current.queue.enqueue('second'),
        hook.result.current.queue.enqueue('third'),
      ];
    });
    act(() => {
      for (const id of ids) harness.steer.handleSteerFromQueue(id);
    });
    const secondSteerId = (harness.sender.steerMessage.mock.calls[1][1] as { steerId: string }).steerId;

    receipt({ steerId: secondSteerId, sessionId: 'session-a', status: 'folded' });

    // The confirmed fold retires its own row; the other two stay in flight.
    expect(hook.result.current.queue.queue.map(item => item.status)).toEqual([
      'steering', 'steering',
    ]);
  });

  it('retires a settled Codex row: the fold badge lives in the transcript', () => {
    // Codex persists the steer with its own "inserted" badge (live bubble and
    // history rewrite alike), so a queue row would only repeat what the
    // transcript already says: a confirmed fold retires the row.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('inserted'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'folded' });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue).toHaveLength(0);
  });

  it('drops a settled Claude row because its transcript carries the badge', () => {
    // Claude confirms the insertion in the transcript itself, so the queue row
    // has nothing left to show.
    const { harness, hook } = renderSteer({ provider: 'claude' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('inserted'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'folded' });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue).toHaveLength(0);
  });

  it('marks a Codex row unconfirmed even when the row is still present', () => {
    // The transport was disposed while the row was still queued: the row must
    // name its outcome instead of staying in flight forever.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('disposed'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'cancel_refused_disposed' });

    const row = hook.result.current.queue.queue.find(item => item.id === id);
    expect(row?.status).toBe('steered-failed');
    // The row was never removed, so it must not be restored from the backup.
    expect(hook.result.current.queue.queue).toHaveLength(1);
  });

  it('marks an unconfirmed Codex steer as sent rather than inserted', () => {
    // The TTL backstop only means the CLI never answered. Claiming an
    // insertion nobody confirmed would be a false terminal marker.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('unconfirmed'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });

    expect(statusOf(hook.result.current.queue, id)).toBe('steered-unconfirmed');
    // The bubble is neutral too: sent, but not confirmed.
    expect(hook.result.current.messages[0].steerUnconfirmed).toBe(true);
  });

  it('marks a Codex row unconfirmed when the turn ends before a receipt', () => {
    // The turn ended and the CLI never confirmed the insertion. The row must
    // not claim it was inserted.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('turn ended'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });

    act(() => { harness.steer.settleUnsettledAtStreamEnd(); });

    expect(statusOf(hook.result.current.queue, id)).toBe('steered-unconfirmed');
    expect(hook.result.current.queue.queue).toHaveLength(1);
  });

  it('lets a late fold retire a row an unconfirmed backstop kept', () => {
    // The backstop is not the last word: a real fold receipt still arrives.
    // It upgrades the bubble to the confirmed badge and retires the row the
    // backstop had kept visible (Codex rules, captured per attempt).
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('late fold'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-unconfirmed');

    receipt({ steerId, sessionId: 'session-a', status: 'folded' });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue).toHaveLength(0);
    expect(hook.result.current.messages[0].steerUnconfirmed).toBe(false);
  });

  it('retires a Codex deferred row: the transcript names the separate turn', () => {
    // A steer deferred to the next turn still reaches the transcript (with
    // its own deferred badge), so the queue row retires like a fold.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('deferred'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'deferred_to_next_turn' });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue).toHaveLength(0);
    expect(hook.result.current.messages[0]).toMatchObject({ steerDeferred: true, steerPending: false });
  });
  it.each(['folded', 'rejected'])('keeps a new attempt on the same row through a late %s', status => {
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('correction'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const first = harness.sender.steerMessage.mock.calls[0][1];
    receipt({ ...first, status: 'undelivered', reason: 'delivery_unknown' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-unconfirmed');
    act(() => hook.result.current.queue.requeue(id));
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const second = harness.sender.steerMessage.mock.calls[1][1];
    receipt({ ...first, status });
    expect(hook.result.current.queue.queue[0]).toMatchObject({ id, status: 'steering', steerAttemptId: second.steerId });
    receipt({ ...second, status: 'folded' });
    expect(hook.result.current.queue.queue).toHaveLength(0);
  });

  it('uses the originating Codex provider to explain a closed runtime', () => {
    const { harness, hook } = renderSteer({ provider: 'codex', translate: ((key: string) => key) as TFunction });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('correction'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    harness.providerRef.current = 'claude';
    receipt({ ...harness.sender.steerMessage.mock.calls[0][1], status: 'rejected', reason: 'runtime_closed' });
    expect(hook.result.current.queue.queue[0].steerReason).toBe('codex_runtime_closed');
    expect(harness.addToast).toHaveBeenCalledWith('chat.steer.rejected.codex_runtime_closed', 'warning');
  });

  it('validates PI receipts by epoch and keeps unconfirmed rows visible', () => {
    const { harness, hook } = renderSteer({ provider: 'pi' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('pi steer'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const first = harness.sender.steerMessage.mock.calls[0][1];
    expect(first).toMatchObject({ sessionId: 'session-a', runtimeSessionEpoch: 'epoch' });

    receipt({ ...first, status: 'folded', turnId: 'another-turn' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');

    // A receipt for another runtime epoch cannot settle this attempt.
    receipt({ ...first, status: 'rejected', runtimeSessionEpoch: 'other-epoch' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');

    receipt({ ...first, status: 'accepted' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-unconfirmed');

    receipt({ ...first, status: 'folded' });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.messages[0].steerUnconfirmed).toBe(false);
  });

  it('uses the originating PI provider to explain a closed runtime', () => {
    const { harness, hook } = renderSteer({ provider: 'pi', translate: ((key: string) => key) as TFunction });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('correction'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    harness.providerRef.current = 'claude';
    receipt({ ...harness.sender.steerMessage.mock.calls[0][1], status: 'rejected', reason: 'runtime_closed' });
    expect(hook.result.current.queue.queue[0].status).toBe('steered-failed');
    expect(hook.result.current.queue.queue[0].steerReason).toBe('pi_runtime_closed');
    expect(harness.addToast).toHaveBeenCalledWith('chat.steer.rejected.pi_runtime_closed', 'warning');
  });

  it('keeps a PI steer rejected after Stop out of automatic dispatch', () => {
    const { harness, hook } = renderSteer({ provider: 'pi' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('B-follow'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'no_active_turn' });

    expect(hook.result.current.queue.queue).toMatchObject([
      { id, content: 'B-follow', status: 'steered-failed', steerReason: 'no_active_turn' },
    ]);
    expect(harness.steer.handleSteerFromQueue(id)).toBe('blocked');
    expect(harness.sender.steerMessage).toHaveBeenCalledTimes(1);
  });

  it('keeps a rejected PI attachment editable and out of automatic dispatch', () => {
    const { harness, hook } = renderSteer({ provider: 'pi' });
    const attachment = {
      id: 'attachment-1',
      fileName: 'oversized.png',
      mediaType: 'image/png',
      data: 'AA==',
    };
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('keep draft', [attachment]); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'attachment_failed' });

    expect(hook.result.current.queue.queue).toMatchObject([{
      id,
      content: 'keep draft',
      attachments: [attachment],
      status: 'steered-failed',
      steerReason: 'attachment_failed',
    }]);
    expect(harness.steer.handleSteerFromQueue(id)).toBe('blocked');
    expect(harness.sender.steerMessage).toHaveBeenCalledTimes(1);
  });

  it('names the reason a steer was refused on the row', () => {
    // The toast alone disappears with the next action; the row names it.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('refused'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'no_active_turn' });

    const row = hook.result.current.queue.queue.find(item => item.id === id);
    expect(row?.steerReason).toBe('no_active_turn');
    // The row stays sendable: the CLI never took it.
    expect(row?.status).toBeUndefined();
  });

  it('names the reason a steer was not delivered on the row', () => {
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('not delivered'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'turn_failed' });

    const row = hook.result.current.queue.queue.find(item => item.id === id);
    expect(row?.status).toBe('steered-failed');
    expect(row?.steerReason).toBe('turn_failed');
  });

  it('keeps the Claude undelivered row free of a reason', () => {
    // Claude keeps its original behaviour: the failed row stays visible and
    // only the toast explains the failure.
    const { harness, hook } = renderSteer({ provider: 'claude' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('not delivered'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'turn_failed' });

    const row = hook.result.current.queue.queue.find(item => item.id === id);
    expect(row?.status).toBe('steered-failed');
    expect(row?.steerReason).toBeUndefined();
  });

  it('settles a steer by the provider that received it, not the current one', () => {
    // The user can switch the provider tab while a steer is in flight. The
    // attempt must still be settled by the rules of the provider that took
    // it: a Codex backstop keeps its row visible as unconfirmed even after
    // the tab moved to Claude (a confirmed fold retires rows for both).
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('switched tab'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    harness.providerRef.current = 'claude';

    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });

    expect(statusOf(hook.result.current.queue, id)).toBe('steered-unconfirmed');
    expect(hook.result.current.queue.queue).toHaveLength(1);
  });

  it('keeps the Claude refusal reason off the queue row', () => {
    // Claude keeps its original behaviour: the row goes back to the queue
    // untouched and only the toast names the refusal.
    const { harness, hook } = renderSteer({ provider: 'claude' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('refused'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'no_active_turn' });

    const row = hook.result.current.queue.queue.find(item => item.id === id);
    expect(row?.status).toBeUndefined();
    expect(row?.steerReason).toBeUndefined();
  });

  it('restores the row and retracts the bubble when the sender refuses the steer', () => {
    const { harness, hook } = renderSteer({ steerOutcome: 'blocked' });
    act(() => { hook.result.current.queue.enqueue('refused steer'); });
    const id = hook.result.current.queue.queue[0].id;

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('blocked'); });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.messages).toHaveLength(0);
  });

  it('resetSteerState drops timers so a later TTL cannot touch the new session', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('left behind'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    act(() => { harness.steer.resetSteerState(); });
    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });

    // The attempt is gone: neither its TTL nor a late receipt can settle a row.
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    receipt({ steerId, sessionId: 'session-a', status: 'folded' });
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
  });

  it('ignores a steer click on a row that is not queued', () => {
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('busy row'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { hook.result.current.queue.markSteeredUnconfirmed(id); });

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('blocked'); });
    expect(harness.sender.steerMessage).not.toHaveBeenCalled();
  });

  it('does not steer an unknown row', () => {
    const { harness } = renderSteer();
    act(() => { expect(harness.steer.handleSteerFromQueue('missing')).toBe('blocked'); });
    expect(harness.sender.steerMessage).not.toHaveBeenCalled();
  });

  it('does not requeue a row deleted while it was steering', () => {
    // Deleting a steering row must not let a late rejected receipt re-insert
    // it at the head and auto-send it. The UI hides the delete button for
    // `steering`; this pins the state machine half of the same guard.
    const { harness, hook } = renderSteer();
    act(() => { hook.result.current.queue.enqueue('deleted mid-flight'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    act(() => { hook.result.current.queue.dequeue(id); });
    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'attachment_limit' });

    // The row is gone and nothing was re-inserted.
    expect(hook.result.current.queue.queue).toHaveLength(0);
    expect(hook.result.current.messages).toHaveLength(0);
  });

  it('ignores a receipt for a session other than the one the steer was sent under', () => {
    // The dispatch-time session id is what a receipt must name. A session
    // switch that happens afterwards must not let another session's receipt
    // settle (or requeue) the row.
    const { harness, hook } = renderSteer({ sessionId: 'session-a' });
    act(() => { hook.result.current.queue.enqueue('left behind'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-b', status: 'rejected', reason: 'runtime_closed' });

    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    expect(hook.result.current.queue.queue).toHaveLength(1);
  });

  it('accepts a receipt when the steer was dispatched without a bound session', () => {
    // Java fills a blank sessionId from the bound session, so the webview has
    // no identity to compare against in this window; refusing would strand the
    // row until the TTL mislabels it as delivered.
    const { harness, hook } = renderSteer({ sessionId: null });
    act(() => { hook.result.current.queue.enqueue('bound later'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'folded' });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
  });

  it('never evicts a steering attempt when the map is full', () => {
    const { harness, hook } = renderSteer();
    // Fill past the bound (64) with settled attempts, then start one more.
    act(() => {
      for (let i = 0; i < 64; i += 1) hook.result.current.queue.enqueue(`settled ${i}`);
    });
    act(() => {
      for (const row of hook.result.current.queue.queue) {
        harness.steer.handleSteerFromQueue(row.id);
      }
    });
    // Settle them all through the TTL, leaving an empty map.
    act(() => { vi.advanceTimersByTime(STEER_TTL_MS); });

    act(() => { hook.result.current.queue.enqueue('still in flight'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls.at(-1)![1].steerId as string;

    // 64 settled attempts are already in the map; this new one must stay
    // matchable, so its receipt still settles the row.
    receipt({ steerId, sessionId: 'session-a', status: 'folded' });
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(harness.steer.hasUnsettledSteers()).toBe(false);
  });

  it('translates a rejection toast instead of showing the raw reason code', () => {
    // The key must exist in the locales; the default value is the translated
    // text, never the bare code.
    const translate = ((key: string, opts?: { defaultValue?: string }) => {
      if (key === 'chat.steer.rejected.attachment_limit') return 'TRANSLATED_LIMIT';
      return opts?.defaultValue ?? key;
    }) as TFunction;
    const { harness, hook } = renderSteer({ translate });
    act(() => { hook.result.current.queue.enqueue('too many files'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'attachment_limit' });

    expect(harness.addToast).toHaveBeenCalledWith('TRANSLATED_LIMIT', 'warning');
  });

  it('renders the unsupported_provider rejection reason from the locales, not the fallback', () => {
    const translate = ((key: string, opts?: { defaultValue?: string }) => {
      if (key === 'chat.steer.rejected.unsupported_provider') return 'TRANSLATED_PROVIDER';
      return opts?.defaultValue ?? key;
    }) as TFunction;
    const { harness, hook } = renderSteer({ translate });
    act(() => { hook.result.current.queue.enqueue('provider message'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'unsupported_provider' });

    expect(harness.addToast).toHaveBeenCalledWith('TRANSLATED_PROVIDER', 'warning');
  });

  it('renders the duplicate_steer_id rejection reason from the locales, not the fallback', () => {
    const translate = ((key: string, opts?: { defaultValue?: string }) => {
      if (key === 'chat.steer.rejected.duplicate_steer_id') return 'TRANSLATED_DUPLICATE';
      return opts?.defaultValue ?? key;
    }) as TFunction;
    const { harness, hook } = renderSteer({ translate });
    act(() => { hook.result.current.queue.enqueue('duplicate message'); });
    const id = hook.result.current.queue.queue[0].id;
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = harness.sender.steerMessage.mock.calls[0][1].steerId as string;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'duplicate_steer_id' });

    expect(harness.addToast).toHaveBeenCalledWith('TRANSLATED_DUPLICATE', 'warning');
  });

  it.each(['claude', 'codex'])('does not requeue a row rejected as duplicate_steer_id under %s', provider => {
    // Opinion 4: `duplicate_steer_id` means the daemon already injected this
    // steer, so restoring the backup would hand the message to the idle
    // dispatcher and send it a second time. The row keeps its current steer
    // state (still steering — the live turn has the message) and only the
    // toast names the duplicate. No restore, no re-dispatch.
    const { harness, hook } = renderSteer({ provider });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('duplicate message'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;
    const rowsBefore = hook.result.current.queue.queue.length;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'duplicate_steer_id' });

    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    expect(hook.result.current.queue.queue).toHaveLength(rowsBefore);
    expect(harness.addToast).toHaveBeenCalledWith(expect.any(String), 'warning');
    // The idle dispatcher never gets the row: it is not queued, so turning the
    // turn idle does not send it again.
    act(() => { hook.result.current.setLoading(false); });
    expect(harness.sender.steerMessage).toHaveBeenCalledOnce();
    expect(hook.result.current.queue.queue.find(item => item.id === id)?.status).toBe('steering');
  });

  it.each(['claude', 'codex'])('still requeues an ordinary rejection under %s', provider => {
    // Guard against over-broad skipping: only duplicate_steer_id keeps the row
    // out of the queue. A refusal for another reason puts it back so it can
    // still be sent as a normal message.
    const { harness, hook } = renderSteer({ provider });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('ordinary refusal'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    receipt({ steerId, sessionId: 'session-a', status: 'rejected', reason: 'no_active_turn' });

    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue).toHaveLength(1);
  });

  it.each(['claude', 'codex'])('blocks steering a state-changing command under %s', provider => {
    // A steer injects the message as user input, so a control command would
    // arrive as literal text and skip the behaviour it stands for. The row
    // stays queued and the user is told why nothing was inserted.
    const { harness, hook } = renderSteer({ provider });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('/plan add the missing tests'); });

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('blocked'); });

    expect(harness.sender.steerMessage).not.toHaveBeenCalled();
    expect(statusOf(hook.result.current.queue, id)).toBeUndefined();
    expect(hook.result.current.queue.queue).toHaveLength(1);
    expect(hook.result.current.messages).toHaveLength(0);
    expect(harness.addToast).toHaveBeenCalledWith(
      'This command cannot be inserted into a running turn.', 'warning',
    );
  });

  it.each(['/compact', '/review', '/init', '/new', '/resume'])('blocks steering the %s command', command => {
    const { harness, hook } = renderSteer();
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue(command); });

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('blocked'); });
    expect(harness.sender.steerMessage).not.toHaveBeenCalled();
  });

  it('steers an image-only row and sends the attachments with the attempt', () => {
    // 附加 3: a row without text (pure paste) must stay steerable — the state
    // machine classifies its empty content as ordinary prompt text, and the
    // recovery backup carries the attachment for a late restore.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => {
      id = hook.result.current.queue.enqueue('', [
        { id: 'att-1', fileName: 'shot.png', mediaType: 'image/png', data: 'AAAA' },
      ] as never);
    });

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('started'); });

    const [item, opts] = harness.sender.steerMessage.mock.calls[0] as [
      { attachments?: unknown[] }, { steerId: string },
    ];
    expect(item.attachments).toHaveLength(1);
    expect(opts.steerId).toBeTruthy();
    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    // The bubble renders the image block, not an empty text row.
    expect(hook.result.current.messages[0].raw).toMatchObject({ steerAttachments: [{ fileName: 'shot.png' }] });

    // An authoritative non-delivery restores the image row, not a text-less ghost.
    receipt({ steerId: opts.steerId, sessionId: 'session-a', status: 'undelivered', reason: 'turn_failed' });
    const row = hook.result.current.queue.queue.find(item2 => item2.id === id)!;
    expect(row.status).toBe('steered-failed');
    expect(row.attachments).toEqual([{ id: 'att-1', fileName: 'shot.png', mediaType: 'image/png', data: 'AAAA' }]);
  });

  it('steers two rows with identical text as independent attempts', () => {
    // 附加 3: "continue" twice. Each click owns a fresh attempt id; one
    // receipt settles exactly one row, and the text alone never merges them.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let first = '';
    let second = '';
    act(() => {
      first = hook.result.current.queue.enqueue('continue');
      second = hook.result.current.queue.enqueue('continue');
    });
    act(() => {
      harness.steer.handleSteerFromQueue(first);
      harness.steer.handleSteerFromQueue(second);
    });
    const firstSteerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;
    const secondSteerId = (harness.sender.steerMessage.mock.calls[1][1] as { steerId: string }).steerId;
    expect(secondSteerId).not.toBe(firstSteerId);
    expect(hook.result.current.messages).toHaveLength(2);

    receipt({ steerId: firstSteerId, sessionId: 'session-a', status: 'folded' });

    // Only the folded row retires; the identical-text twin keeps its own state.
    expect(hook.result.current.queue.queue.map(row => row.id)).toEqual([second]);
    expect(hook.result.current.queue.queue[0].status).toBe('steering');
    expect(hook.result.current.messages.filter(m => m.steerPending)).toHaveLength(1);
  });

  it('drops every recovery copy when the session resets, so a late receipt cannot restore', () => {
    // 附加 3 (webview side of the ledger cleanup): switching sessions releases
    // the attempt map, and with it the backups. A terminal receipt that arrives
    // after the reset must not re-insert the previous session's row into the
    // new one, even when the old row was already cleared from the queue.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('left behind'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    act(() => { hook.result.current.queue.clearQueue(); });
    act(() => { harness.steer.resetSteerState(); });

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'cancelled' });
    expect(hook.result.current.queue.queue).toHaveLength(0);
  });

  it('still steers an unknown slash command', () => {
    // Only commands the classifier recognises are refused: a custom prompt
    // command is ordinary text the running turn can receive.
    const { harness, hook } = renderSteer();
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('/foo use the other file'); });

    act(() => { expect(harness.steer.handleSteerFromQueue(id)).toBe('started'); });

    expect(statusOf(hook.result.current.queue, id)).toBe('steering');
    expect(harness.addToast).not.toHaveBeenCalled();
  });

  it('keeps a persisted steer row when an undelivered receipt arrives', () => {
    // The CLI already wrote its own row for this attempt, so the webview
    // bubble was replaced by that row. An authoritative non-delivery must not
    // delete a transcript row the provider persisted; it only downgrades the
    // badge, because the attempt itself never confirmed.
    const { harness, hook } = renderSteer({ provider: 'codex' });
    let id = '';
    act(() => { id = hook.result.current.queue.enqueue('persisted'); });
    act(() => { harness.steer.handleSteerFromQueue(id); });
    const steerId = (harness.sender.steerMessage.mock.calls[0][1] as { steerId: string }).steerId;

    // A persisted row carries the attempt id in raw only (no top-level id).
    const persisted: ClaudeMessage = {
      type: 'user',
      content: 'persisted',
      steered: true,
      raw: { uuid: 'row-1', steered: true, steerId },
    };
    act(() => { hook.result.current.setMessages([persisted]); });

    receipt({ steerId, sessionId: 'session-a', status: 'undelivered', reason: 'turn_failed' });

    expect(hook.result.current.messages).toHaveLength(1);
    expect(hook.result.current.messages[0]).toMatchObject({
      content: 'persisted', steerPending: false, steerUnconfirmed: true, isOptimistic: false,
    });
    // The queue row still names the failure so the user can send it again.
    expect(statusOf(hook.result.current.queue, id)).toBe('steered-failed');
    expect(hook.result.current.queue.queue.find(item => item.id === id)?.steerReason).toBe('turn_failed');
  });
});
