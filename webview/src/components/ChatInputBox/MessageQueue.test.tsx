import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { useState } from 'react';
import type { TFunction } from 'i18next';
import { MessageQueue } from './MessageQueue';
import { useMessageQueue } from '../../hooks/useMessageQueue';
import type { QueuedMessage } from '../../hooks/useMessageQueue';
import type { Attachment } from './types';

const t = ((key: string, options?: Record<string, unknown>) =>
  typeof options?.position === 'number' ? `${key}:${options.position}` : key) as unknown as TFunction;

const attachment: Attachment = { id: 'att-1', fileName: 'notes.txt', mediaType: 'text/plain', data: 'aGk=' };

const createQueue = (): QueuedMessage[] => [
  { id: 'q-1', content: 'first message', queuedAt: 1 },
  { id: 'q-2', content: 'second message', attachments: [attachment], queuedAt: 2 },
];

describe('MessageQueue', () => {
  it('sends the selected row with the up arrow before Edit', () => {
    const onSendNow = vi.fn();
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    render(<MessageQueue queue={createQueue()} onRemove={onRemove} onEdit={onEdit} onSendNow={onSendNow} t={t} />);

    const send = screen.getByRole('button', { name: 'chat.queue.sendNowLabel:2' });
    expect(send.getAttribute('type')).toBe('button');
    expect(send.querySelector('.codicon-arrow-up')?.getAttribute('aria-hidden')).toBe('true');
    expect(send.nextElementSibling).toBe(screen.getAllByTitle('chat.queue.edit')[0]);
    fireEvent.click(send);
    expect(onSendNow).toHaveBeenCalledExactlyOnceWith('q-2');
    expect(onEdit).not.toHaveBeenCalled();
    expect(onRemove).not.toHaveBeenCalled();
  });

  it('renders an edit button for every queued message and reports the edited id', () => {
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    render(<MessageQueue queue={createQueue()} onRemove={onRemove} onEdit={onEdit} t={t} />);

    // Rows render in reverse queue order, so the first button belongs to q-2 —
    // the message closest to the input (the acceptance-scenario "second" item).
    const editButtons = screen.getAllByTitle('chat.queue.edit');
    expect(editButtons).toHaveLength(2);

    fireEvent.click(editButtons[0]);

    expect(onEdit).toHaveBeenCalledExactlyOnceWith('q-2');
    expect(onRemove).not.toHaveBeenCalled();
  });

  it('keeps the remove button wired to its own callback', () => {
    const onEdit = vi.fn();
    const onRemove = vi.fn();
    render(<MessageQueue queue={createQueue()} onRemove={onRemove} onEdit={onEdit} t={t} />);

    fireEvent.click(screen.getAllByTitle('chat.queue.remove')[1]);

    expect(onRemove).toHaveBeenCalledExactlyOnceWith('q-1');
    expect(onEdit).not.toHaveBeenCalled();
  });

  it('hides the edit action when no edit handler is wired', () => {
    render(<MessageQueue queue={createQueue()} onRemove={vi.fn()} t={t} />);

    expect(screen.queryAllByTitle('chat.queue.edit')).toHaveLength(0);
    // The remove action stays available, so the row is still usable.
    expect(screen.getAllByTitle('chat.queue.remove')).toHaveLength(2);
  });

  it('exposes accessible names and non-submit buttons', () => {
    render(<MessageQueue queue={createQueue()} onRemove={vi.fn()} onEdit={vi.fn()} t={t} />);

    const edit = screen.getAllByTitle('chat.queue.edit')[0];
    // The name carries the row's position so a screen reader can tell rows apart.
    expect(edit.getAttribute('aria-label')).toBe('chat.queue.editLabel:2');
    expect(edit.getAttribute('type')).toBe('button');
    expect(screen.getAllByTitle('chat.queue.remove').map(button => button.getAttribute('aria-label')))
      .toEqual(['chat.queue.removeLabel:2', 'chat.queue.removeLabel:1']);
    // Icon-only buttons must not rely on the icon font for their name.
    expect(edit.querySelector('.codicon-edit')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('shows nothing while the queue is empty', () => {
    const { container } = render(<MessageQueue queue={[]} onRemove={vi.fn()} onEdit={vi.fn()} t={t} />);

    expect(container.querySelector('.message-queue')).toBeNull();
  });

  it('renders the steer action only for queued rows and only when allowed', () => {
    const onSteer = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'queued', queuedAt: 1 },
      { id: 'q-2', content: 'steering', queuedAt: 2, status: 'steering' },
    ];
    const { rerender } = render(
      <MessageQueue queue={queue} onRemove={vi.fn()} onSteer={onSteer} canSteer t={t} />,
    );

    // One steer button: only the queued row has it.
    const steerButtons = screen.getAllByTitle('chat.queue.steer');
    expect(steerButtons).toHaveLength(1);
    fireEvent.click(steerButtons[0]);
    expect(onSteer).toHaveBeenCalledExactlyOnceWith('q-1');

    // The capability gate hides it entirely.
    rerender(<MessageQueue queue={queue} onRemove={vi.fn()} onSteer={onSteer} canSteer={false} t={t} />);
    expect(screen.queryAllByTitle('chat.queue.steer')).toHaveLength(0);
  });

  it('hides the steer action on a command row and keeps it on custom commands', () => {
    // A slash command cannot be inserted into the running turn: it would
    // arrive as literal text instead of doing what it stands for.
    const onSteer = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: '/plan rewrite the parser', queuedAt: 1 },
      { id: 'q-2', content: '/compact', queuedAt: 2 },
      { id: 'q-3', content: '/foo custom prompt', queuedAt: 3 },
      { id: 'q-4', content: 'plain follow-up', queuedAt: 4 },
    ];
    render(<MessageQueue queue={queue} onRemove={vi.fn()} onSteer={onSteer} canSteer t={t} />);

    // Only the custom command and the plain row offer a steer button; the rows
    // render in reverse queue order.
    const steerButtons = screen.getAllByTitle('chat.queue.steer');
    expect(steerButtons).toHaveLength(2);
    fireEvent.click(steerButtons[0]);
    fireEvent.click(steerButtons[1]);
    expect(onSteer.mock.calls.map(([id]) => id)).toEqual(['q-4', 'q-3']);
  });

  it('offers Send now only on queued rows', () => {
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'queued', queuedAt: 1 },
      { id: 'q-2', content: 'steering', queuedAt: 2, status: 'steering' },
      { id: 'q-3', content: 'failed', queuedAt: 3, status: 'steered-failed' },
    ];
    render(<MessageQueue queue={queue} onRemove={vi.fn()} onSendNow={vi.fn()} t={t} />);
    expect(screen.getAllByTitle('chat.queue.sendNow')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'chat.queue.sendNowLabel:1' })).toBeTruthy();
  });

  it('names each steered row state on the row itself', () => {
    // The queue row is the only place the user can see what happened to a
    // steered message, so every state must carry its own readable label.
    const tWithDefaults = ((key: string, options?: Record<string, unknown>) =>
      (options?.defaultValue as string | undefined) ?? key) as unknown as TFunction;
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'in flight', queuedAt: 1, status: 'steering' },
      { id: 'q-2', content: 'inserted', queuedAt: 2, status: 'steered' },
      { id: 'q-3', content: 'sent', queuedAt: 3, status: 'steered-unconfirmed' },
      { id: 'q-4', content: 'not delivered', queuedAt: 4, status: 'steered-failed', steerReason: 'turn_failed' },
      { id: 'q-5', content: 'refused', queuedAt: 5, steerReason: 'no_active_turn' },
    ];
    const { container } = render(<MessageQueue queue={queue} onRemove={vi.fn()} t={tWithDefaults} />);

    const states = Array.from(container.querySelectorAll('.message-queue-state'));
    expect(states).toHaveLength(5);
    // Every state names itself. The rows render in reverse queue order, so the
    // last queued row comes first.
    expect(states[0].textContent).toContain('Insertion refused');
    expect(states[1].textContent).toContain('Not delivered');
    expect(states[2].textContent).toContain('Sent, not confirmed');
    expect(states[3].textContent).toContain('Inserted into this turn');
    expect(states[4].textContent).toContain('Inserting into this turn');
    // Each row carries its own state.
    expect(container.querySelectorAll('[data-queue-state]')).toHaveLength(5);
    expect(container.querySelectorAll('[data-queue-state="steering"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-queue-state="steered"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-queue-state="steered-unconfirmed"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-queue-state="steered-failed"]')).toHaveLength(1);
  });

  it('does not claim an insertion for a row that was only sent', () => {
    // The neutral state must never read as a confirmed insertion.
    const tWithDefaults = ((key: string, options?: Record<string, unknown>) =>
      (options?.defaultValue as string | undefined) ?? key) as unknown as TFunction;
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'sent', queuedAt: 1, status: 'steered-unconfirmed' },
    ];
    const { container } = render(<MessageQueue queue={queue} onRemove={vi.fn()} t={tWithDefaults} />);

    const state = container.querySelector('.message-queue-state')!;
    expect(state.textContent).not.toContain('Inserted into this turn');
    expect(state.getAttribute('data-queue-state')).toBe('steered-unconfirmed');
  });

  it('hides edit and drag controls for non-queued rows', () => {
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'queued', queuedAt: 1 },
      { id: 'q-2', content: 'steered', queuedAt: 2, status: 'steered' },
      { id: 'q-3', content: 'failed', queuedAt: 3, status: 'steered-failed' },
    ];
    render(
      <MessageQueue queue={queue} onRemove={vi.fn()} onEdit={vi.fn()} onReorder={vi.fn()} t={t} />,
    );

    expect(screen.getAllByTitle('chat.queue.edit')).toHaveLength(1);
    expect(screen.getAllByTitle('chat.queue.reorderHint')).toHaveLength(1);
    // Every row still carries its anchor so rendering and tests can find it.
    expect(document.querySelectorAll('[data-drag-sort-id]')).toHaveLength(3);
  });

  it('allows a rejected attachment to be edited before retry', () => {
    const onEdit = vi.fn();
    const queue: QueuedMessage[] = [{ id: 'failed', content: 'keep draft', queuedAt: 1,
      status: 'steered-failed', steerReason: 'attachment_failed' }];
    const { container } = render(<MessageQueue queue={queue} onRemove={vi.fn()} onEdit={onEdit} t={t} />);
    fireEvent.click(container.querySelector('.message-queue-edit')!);
    expect(onEdit).toHaveBeenCalledExactlyOnceWith('failed');
  });

  it('asks for confirmation before requeueing a steered-failed row', () => {
    const onRequeue = vi.fn();
    // Resolve defaultValue so the assertion sees the real warning text.
    const tWithDefaults = ((key: string, options?: Record<string, unknown>) =>
      (options?.defaultValue as string | undefined) ?? key) as unknown as TFunction;
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'queued', queuedAt: 1 },
      { id: 'q-2', content: 'failed', queuedAt: 2, status: 'steered-failed' },
    ];
    render(<MessageQueue queue={queue} onRemove={vi.fn()} onRequeue={onRequeue} t={tWithDefaults} />);

    const requeueButtons = document.querySelectorAll('.message-queue-requeue');
    expect(requeueButtons).toHaveLength(1);
    // Clicking opens the in-app dialog; the row is not requeued yet.
    fireEvent.click(requeueButtons[0]);
    expect(onRequeue).not.toHaveBeenCalled();
    const dialog = document.querySelector('.confirm-dialog');
    expect(dialog).not.toBeNull();
    // The warning says the message may already have run (cancelAsyncMessage false).
    expect(dialog?.textContent).toContain('may already have been executed');

    fireEvent.click(document.querySelector('.confirm-dialog .confirm-button')!);
    expect(onRequeue).toHaveBeenCalledExactlyOnceWith('q-2');
    // The dialog closes after the decision.
    expect(document.querySelector('.confirm-dialog')).toBeNull();
  });

  it('does not requeue when the confirmation is cancelled', () => {
    const onRequeue = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'failed', queuedAt: 1, status: 'steered-failed' },
    ];
    render(<MessageQueue queue={queue} onRemove={vi.fn()} onRequeue={onRequeue} t={t} />);

    fireEvent.click(document.querySelectorAll('.message-queue-requeue')[0]);
    fireEvent.click(document.querySelector('.confirm-dialog .cancel-button')!);

    expect(onRequeue).not.toHaveBeenCalled();
    expect(document.querySelector('.confirm-dialog')).toBeNull();
  });

  it('hides the remove action on a steering row so a late receipt cannot revive it', () => {
    const onRemove = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'in flight', queuedAt: 1, status: 'steering' },
      { id: 'q-2', content: 'queued', queuedAt: 2 },
    ];
    render(<MessageQueue queue={queue} onRemove={onRemove} t={t} />);

    // Only the queued row offers removal.
    const removeButtons = screen.getAllByTitle('chat.queue.remove');
    expect(removeButtons).toHaveLength(1);
    fireEvent.click(removeButtons[0]);
    expect(onRemove).toHaveBeenCalledExactlyOnceWith('q-2');
  });

  it('gives an orphan steering row restored from a cold restart both discard and retry', () => {
    // Opinion 5: the saved steering row had no recovery controls at all. It
    // carries the backup's `dispatching` marker and no live attempt, so the
    // user must be able to discard it (remove) and to retry it (requeue).
    const onRemove = vi.fn();
    const onRequeue = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'orphan steering', queuedAt: 1, status: 'steering', dispatching: true },
    ];
    render(<MessageQueue queue={queue} onRemove={onRemove} onRequeue={onRequeue} t={t} />);

    expect(screen.getAllByTitle('chat.queue.remove')).toHaveLength(1);
    fireEvent.click(document.querySelectorAll('.message-queue-requeue')[0]);
    fireEvent.click(document.querySelector('.confirm-dialog .confirm-button')!);
    expect(onRequeue).toHaveBeenCalledExactlyOnceWith('q-1');
  });

  it('offers retry and discard for a steered-unconfirmed row', () => {
    const onRemove = vi.fn();
    const onRequeue = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'sent once', queuedAt: 1, status: 'steered-unconfirmed' },
    ];
    render(<MessageQueue queue={queue} onRemove={onRemove} onRequeue={onRequeue} t={t} />);

    expect(document.querySelectorAll('.message-queue-requeue')).toHaveLength(1);
    // Discard stays available: the row may already live in the transcript.
    expect(screen.getAllByTitle('chat.queue.remove')).toHaveLength(1);
    fireEvent.click(document.querySelectorAll('.message-queue-requeue')[0]);
    fireEvent.click(document.querySelector('.confirm-dialog .confirm-button')!);
    expect(onRequeue).toHaveBeenCalledExactlyOnceWith('q-1');
  });

  it('keeps a live (non-orphan) steering row without retry or discard', () => {
    // A live attempt still owns the row: neither control may break it, matching
    // the pre-fix behaviour for in-flight steers (no dispatching marker).
    const onRequeue = vi.fn();
    const onRemove = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'q-1', content: 'in flight', queuedAt: 1, status: 'steering' },
    ];
    render(<MessageQueue queue={queue} onRemove={onRemove} onRequeue={onRequeue} t={t} />);

    expect(document.querySelectorAll('.message-queue-requeue')).toHaveLength(0);
    expect(screen.queryAllByTitle('chat.queue.remove')).toHaveLength(0);
  });

  it('keeps a pinned row at its original index when the queued rows are reordered', () => {
    // Mirrors the drag path: useDragSort reports only the sortable ids, and the
    // queue's reorder must weave the pinned row back into its slot (W1 fixedIds).
    const onReorder = vi.fn();
    const queue: QueuedMessage[] = [
      { id: 'a', content: 'A', queuedAt: 1, status: 'steering' },
      { id: 'b', content: 'B', queuedAt: 2 },
      { id: 'c', content: 'C', queuedAt: 3 },
    ];
    render(<MessageQueue queue={queue} onRemove={vi.fn()} onReorder={onReorder} t={t} />);

    // Drag handle exists only for B and C.
    const handles = screen.getAllByTitle('chat.queue.reorderHint');
    expect(handles).toHaveLength(2);

    // Keyboard reorder on C (queue index 2, ArrowDown moves it earlier).
    fireEvent.keyDown(handles[0], { key: 'ArrowDown' });
    expect(onReorder).toHaveBeenCalledTimes(1);
    const orderedIds = onReorder.mock.calls[0][0] as string[];
    // The pinned row is never swapped; it stays at index 0.
    expect(orderedIds[0]).toBe('a');
  });
});

describe('MessageQueue requeue through the real queue hook', () => {
  /**
   * Mounts a real useMessageQueue that starts busy, so enqueued rows wait for
   * the dispatcher until `setLoading(false)` is called (as a live turn does).
   */
  const mountWired = (onExecute: (content: string, attachments?: Attachment[]) => 'started') =>
    renderHook(() => {
      const [loading, setLoading] = useState(true);
      const queue = useMessageQueue({ isLoading: loading, onExecute });
      return { queue, setLoading };
    });

  it('requeues a steered-failed row in place and lets the idle dispatcher send it', () => {
    const onExecute = vi.fn(() => 'started' as const);
    const view = mountWired(onExecute);
    let failedId = '';
    act(() => {
      failedId = view.result.current.queue.enqueue('already sent once');
    });
    act(() => {
      view.result.current.queue.markSteering(failedId);
      view.result.current.queue.markSteeredFailed(failedId);
    });
    act(() => { view.result.current.setLoading(false); });
    // Settled rows never dispatch, even when the turn is idle.
    expect(onExecute).not.toHaveBeenCalled();
    expect(view.result.current.queue.queue[0].status).toBe('steered-failed');

    // Keep the turn busy so the requeued row stays visible for the assertion.
    act(() => { view.result.current.setLoading(true); });
    render(
      <MessageQueue
        queue={view.result.current.queue.queue}
        onRemove={vi.fn()}
        onRequeue={id => view.result.current.queue.requeue(id)}
        t={t}
      />,
    );
    fireEvent.click(document.querySelectorAll('.message-queue-requeue')[0]);
    fireEvent.click(document.querySelector('.confirm-dialog .confirm-button')!);

    // The prop reached W1's requeue: same row, back to `queued`, still in place.
    expect(view.result.current.queue.queue[0].id).toBe(failedId);
    expect(view.result.current.queue.queue[0].status).toBeUndefined();
    expect(onExecute).not.toHaveBeenCalled();

    // The idle dispatcher can now select it.
    act(() => { view.result.current.setLoading(false); });
    expect(onExecute).toHaveBeenCalledExactlyOnceWith('already sent once', undefined, {});
    expect(view.result.current.queue.queue).toHaveLength(0);
  });

  it('leaves the row steered-failed when the confirmation is cancelled', () => {
    const onExecute = vi.fn(() => 'started' as const);
    const view = mountWired(onExecute);
    let failedId = '';
    act(() => {
      failedId = view.result.current.queue.enqueue('keep me failed');
    });
    act(() => {
      view.result.current.queue.markSteering(failedId);
      view.result.current.queue.markSteeredFailed(failedId);
    });
    act(() => { view.result.current.setLoading(false); });

    render(
      <MessageQueue
        queue={view.result.current.queue.queue}
        onRemove={vi.fn()}
        onRequeue={id => view.result.current.queue.requeue(id)}
        t={t}
      />,
    );
    fireEvent.click(document.querySelectorAll('.message-queue-requeue')[0]);
    fireEvent.click(document.querySelector('.confirm-dialog .cancel-button')!);

    expect(view.result.current.queue.queue[0].status).toBe('steered-failed');
    expect(onExecute).not.toHaveBeenCalled();
  });
});
