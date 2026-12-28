import { useLayoutEffect } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { QueueRecoveryNotice } from './QueueRecoveryNotice';
import { MessageQueue } from './ChatInputBox/MessageQueue';
import { useMessageQueue } from '../hooks/useMessageQueue';
import type { QueuedMessage, UseMessageQueueReturn } from '../hooks/useMessageQueue';
import { queueRecoveryRequest } from '../hooks/queueRecoveryBridge';

vi.mock('../hooks/queueRecoveryBridge', () => ({ queueRecoveryRequest: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({
  t: (key: string) => key,
}) }));
const request = vi.mocked(queueRecoveryRequest);
const item: QueuedMessage = { id: 'task', content: 'one unsent task', queuedAt: 1 };

function recovery(overrides: Partial<UseMessageQueueReturn['recovery']> = {}): UseMessageQueueReturn['recovery'] {
  return { status: 'saved', candidates: [], paused: false, busy: false,
    restore: vi.fn(), discard: vi.fn(), resume: vi.fn(), retry: vi.fn(), ...overrides };
}

beforeEach(() => { request.mockReset(); });

it.each(['unbound', 'saving', 'saved'])('leaves no notice or live region for a normal %s queue', status => {
  const { container } = render(<QueueRecoveryNotice queue={[item]} recovery={recovery({ status })} />);
  expect(container.firstChild).toBeNull();
});

it('keeps a failed backup visible during retry and removes the notice after success', () => {
  const retry = vi.fn();
  const { rerender, container } = render(
    <QueueRecoveryNotice queue={[item]} recovery={recovery({ status: 'error', writeFailed: true, retry })} />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'chat.queueRecovery.retry' }));
  expect(retry).toHaveBeenCalledOnce();
  rerender(<QueueRecoveryNotice queue={[item]} recovery={recovery({ status: 'saving', writeFailed: true })} />);
  expect(screen.getByText('chat.queueRecovery.retrying')).toBeTruthy();
  rerender(<QueueRecoveryNotice queue={[item]} recovery={recovery()} />);
  expect(container.firstChild).toBeNull();
});

it('shows the recovery decision without announcing background saves and confirms discarding', () => {
  const discard = vi.fn();
  const candidates = [{ owner: 'old', revision: 1, items: [item] }];
  const { rerender } = render(<QueueRecoveryNotice queue={[]} recovery={recovery({ candidates, discard })} />);
  expect(screen.getByText('chat.queueRecovery.available')).toBeTruthy();
  expect(screen.queryByText('chat.queueRecovery.saved')).toBeNull();
  rerender(<QueueRecoveryNotice queue={[]} recovery={recovery({ candidates, discard, status: 'saving' })} />);
  expect(screen.queryByText('chat.queueRecovery.saving')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'chat.queueRecovery.discard' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'common.cancel' }));
  expect(discard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'chat.queueRecovery.discard' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'chat.queueRecovery.discard' }));
  expect(discard).toHaveBeenCalledExactlyOnceWith();
});

it('keeps pause and backup failure actionable together, then goes silent after resume', () => {
  const resume = vi.fn();
  const { rerender, container } = render(
    <QueueRecoveryNotice queue={[item]} recovery={recovery({ paused: true, status: 'error', resume })} />,
  );
  expect(screen.getByRole('button', { name: 'chat.queueRecovery.retry' })).toBeTruthy();
  expect(screen.getByText('chat.queueRecovery.paused')).toBeTruthy();
  rerender(<QueueRecoveryNotice queue={[item]} recovery={recovery({ paused: true, resume })} />);
  expect(screen.queryByText('chat.queueRecovery.saved')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'chat.queueRecovery.resume' }));
  expect(resume).toHaveBeenCalledOnce();
  rerender(<QueueRecoveryNotice queue={[item]} recovery={recovery()} />);
  expect(container.firstChild).toBeNull();
});

it('does not show a queue backup error for an empty new chat without a session ID', () => {
  const { container } = render(<QueueRecoveryNotice queue={[]} recovery={recovery({ status: 'error' })} />);
  expect(container.firstChild).toBeNull();
});

it('keeps retry available after rebinding when the host consumed the last candidate', () => {
  const retry = vi.fn();
  render(<QueueRecoveryNotice queue={[]} recovery={recovery({ status: 'error', unconfirmed: true, retry })} />);
  fireEvent.click(screen.getByRole('button', { name: 'chat.queueRecovery.retry' }));
  expect(retry).toHaveBeenCalledOnce();
});

it.each(['layout', 'normal'])('offers retry for a lost restore reply while the visible queue is still empty (%s)', async timing => {
  let stored: QueuedMessage[] = [];
  let candidates = [{ owner: 'closed', revision: 1, items: [item] }];
  request.mockImplementation(async value => {
    if (value.action === 'bind') return { owner: 'active', candidates };
    if (value.action === 'restore') {
      stored = [item];
      candidates = [];
      throw new Error('QUEUE_RESTORE_UNCONFIRMED');
    }
    if (value.action === 'write') stored = value.items as QueuedMessage[];
    return { items: stored, candidates };
  });
  function Chat() {
    const queue = useMessageQueue({ isLoading: true, onExecute: () => 'started', recoveryScope: {
      provider: 'codex', sessionId: 'history-thread', transitioning: false,
    } });
    // Reproduce a click as soon as the button appears, before the binding effect runs.
    useLayoutEffect(() => {
      if (timing === 'layout' && queue.recovery.candidates.length) {
        screen.getByRole('button', { name: 'chat.queueRecovery.restore' }).click();
      }
    }, [queue.recovery.candidates]);
    return <><QueueRecoveryNotice recovery={queue.recovery} queue={queue.queue} />
      <output aria-label="queued task count">{queue.queue.length}</output></>;
  }
  render(<Chat />);
  if (timing === 'normal') {
    fireEvent.click(await screen.findByRole('button', { name: 'chat.queueRecovery.restore' }));
  }
  const retry = await screen.findByRole('button', { name: 'chat.queueRecovery.retry' });
  expect(screen.getByLabelText('queued task count').textContent).toBe('0');
  expect(request.mock.calls.map(([value]) => value.action)).toEqual(['bind', 'restore']);
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByLabelText('queued task count').textContent).toBe('1'));
  await waitFor(() => expect(request.mock.calls.map(([value]) => value.action)).toEqual(['bind', 'restore', 'list', 'write']));
  expect(stored.map(row => row.id)).toEqual([item.id]);
  expect((screen.getByRole('button', { name: 'chat.queueRecovery.resume' }) as HTMLButtonElement).disabled).toBe(false);
});

it('gives pure-image queued tasks a filename summary', () => {
  const queue: QueuedMessage[] = [{ ...item, content: '', attachments: [
    { id: 'image', fileName: 'screenshot.png', mediaType: 'image/png', data: 'aGk=' },
  ] }];
  const t = ((key: string) => key) as TFunction;
  const { container } = render(<MessageQueue queue={queue} onRemove={vi.fn()} t={t} />);
  expect(container.querySelector('.message-queue-content')?.textContent).toBe('screenshot.png');
});

it('requeues only the reviewed uncertain task and leaves unrelated candidates alone', () => {
  const restore = vi.fn();
  const discard = vi.fn();
  const uncertain = { ...item, id: 'uncertain', content: '', dispatching: true, attachments: [
    { id: 'image', fileName: 'uncertain screenshot.png', mediaType: 'image/png', data: 'aGk=' },
  ] };
  render(<QueueRecoveryNotice queue={[]} recovery={recovery({ restore, discard,
    candidates: [{ owner: 'closed-page', revision: 2, items: [item, uncertain] }] })} />);
  const preview = screen.getByText('uncertain screenshot.png');
  const row = preview.closest('.queue-recovery-review')! as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'chat.queueRecovery.requeue' }));
  expect(restore).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'chat.queueRecovery.requeue' }));
  expect(restore).toHaveBeenCalledExactlyOnceWith('closed-page', 'uncertain');
  fireEvent.click(within(row).getByRole('button', { name: 'chat.queueRecovery.remove' }));
  expect(discard).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'chat.queueRecovery.remove' }));
  expect(discard).toHaveBeenCalledExactlyOnceWith('closed-page', 'uncertain');
});

it('separates uncertain deliveries in the live queue from unavailable attachments', () => {
  const damaged = { ...item, id: 'damaged', content: 'missing image', error: 'INVALID_ATTACHMENT' };
  const candidates = [{ owner: 'closed-page', revision: 2, items: [damaged] }];
  render(<QueueRecoveryNotice queue={[{ ...item, dispatching: true }]} recovery={recovery({ candidates })} />);
  expect(screen.getByText('chat.queueRecovery.review')).toBeTruthy();
  expect(screen.queryByText('chat.queueRecovery.saved')).toBeNull();
  expect(screen.queryByRole('button', { name: 'chat.queueRecovery.restore' })).toBeNull();
  expect(screen.getByText('chat.queueRecovery.uncertain')).toBeTruthy();
  expect(screen.getByText('chat.queueRecovery.damaged')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'chat.queueRecovery.requeue' })).toHaveLength(1);
});

it("names a saved steer row's outcome on the review entry and offers both controls", () => {
  // Opinion 5: after a cold restart the review list is the only surface for
  // orphan steer rows. Each row must state its own steer outcome (not the
  // generic uncertainty copy) and offer BOTH discard and the explicit retry.
  const restore = vi.fn();
  const discard = vi.fn();
  const saved: QueuedMessage[] = [
    { ...item, id: 'orphan', status: 'steering', dispatching: true },
    { ...item, id: 'once', status: 'steered-unconfirmed', dispatching: true },
  ];
  render(<QueueRecoveryNotice queue={[]} recovery={recovery({ restore, discard,
    candidates: [{ owner: 'closed', revision: 1, items: saved }] })} />);
  expect(screen.getByText('chat.queue.steering')).toBeTruthy();
  expect(screen.getByText('chat.queue.steeredUnconfirmed')).toBeTruthy();
  expect(screen.queryByText('chat.queueRecovery.uncertain')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'chat.queueRecovery.requeue' })).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'chat.queueRecovery.remove' })).toHaveLength(2);
  // Both controls route by owner+id so one row's decision never touches the other.
  const orphanRow = screen.getByText('chat.queue.steering').closest('.queue-recovery-review')! as HTMLElement;
  fireEvent.click(within(orphanRow).getByRole('button', { name: 'chat.queueRecovery.requeue' }));
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'chat.queueRecovery.requeue' }));
  expect(restore).toHaveBeenCalledExactlyOnceWith('closed', 'orphan');
});

it('keeps recovery and continue actions disabled while a restore is being committed', () => {
  render(<QueueRecoveryNotice queue={[item]} recovery={recovery({ busy: true, paused: true,
    candidates: [{ owner: 'closed', revision: 1, items: [item] }] })} />);
  for (const key of ['restore', 'discard', 'resume']) {
    expect((screen.getByRole('button', { name: `chat.queueRecovery.${key}` }) as HTMLButtonElement).disabled).toBe(true);
  }
});

it('keeps the write failure visible after the last queued task was sent', () => {
  const retry = vi.fn();
  render(<QueueRecoveryNotice queue={[]} recovery={recovery({ status: 'error', writeFailed: true, retry })} />);
  fireEvent.click(screen.getByRole('button', { name: 'chat.queueRecovery.retry' }));
  expect(retry).toHaveBeenCalledOnce();
});
