import { render, screen } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { expect, it, vi } from 'vitest';
import { UserMessageHeader } from './MessageActionButtons';

const t = ((key: string) => key) as TFunction;

it('renders the date and time of an older chat message without changing its instant', () => {
  const timestamp = '2024-02-05T13:24:00.000Z';
  const props = {
    messageType: 'user' as const, hasCopyableText: true, isQuoted: false, isCopied: false, isSteerPending: true,
    onQuote: vi.fn(), onCopy: vi.fn(), t,
  };
  const { container, rerender } = render(<UserMessageHeader {...props} timestamp={timestamp} />);
  const label = container.querySelector('time');
  expect(screen.getByText('chat.steer.badgePending')).toBeTruthy();
  expect(label?.dateTime).toBe(timestamp);
  expect(label?.textContent).toBe(new Intl.DateTimeFormat(undefined, {
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(timestamp)));

  rerender(<UserMessageHeader {...props} timestamp="invalid" />);
  expect(container.querySelector('time')).toBeNull();
  expect(screen.getByRole('button', { name: 'markdown.copyMessage' })).toBeTruthy();
});

it('keeps actions and steer status available with missing or numeric timestamps', () => {
  const props = {
    messageType: 'user' as const, hasCopyableText: true, isQuoted: false, isCopied: false,
    isSteerPending: true, onQuote: vi.fn(), onCopy: vi.fn(), t,
  };
  const { container, rerender } = render(<UserMessageHeader {...props} />);
  for (const timestamp of [undefined, '', 'invalid', 0, 1707139440000]) {
    rerender(<UserMessageHeader {...props} timestamp={timestamp} />);
    expect(container.querySelector('time')?.dateTime).toBe(
      typeof timestamp === 'number' ? new Date(timestamp).toISOString() : undefined,
    );
    expect(screen.getAllByRole('button')).toHaveLength(2);
    expect(container.querySelector('.message-steer-badge-pending')).toBeTruthy();
  }
});
