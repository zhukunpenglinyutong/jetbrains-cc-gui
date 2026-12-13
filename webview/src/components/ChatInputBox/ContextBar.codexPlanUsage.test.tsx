import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionSupplierContext } from '../../contexts/SessionSupplierContext';
import type { SessionSupplierState } from '../../hooks/useSessionSuppliers';
import i18n from '../../i18n/config';
import { SPECIAL_PROVIDER_IDS } from '../../types/provider';
import { PLAN_USAGE_WINDOW_STORAGE_KEY } from '../../utils/planUsagePace';
import { ContextBar } from './ContextBar';

const LOGIN = SPECIAL_PROVIDER_IDS.CODEX_CLI_LOGIN;
const MANAGED = 'codex-api-provider';
const session: SessionSupplierState = {
  provider: 'codex',
  suppliers: [
    { id: LOGIN, name: 'CLI login', available: true },
    { id: MANAGED, name: 'Codex API provider', available: true },
  ],
  supplierId: LOGIN,
  activeSupplierId: LOGIN,
  bindingToken: 'binding-a',
  pending: false,
  busy: false,
  error: false,
  missing: false,
  deferred: false,
  refresh: vi.fn(),
  selectSupplier: vi.fn(),
  thinkingSettings: null,
};

beforeEach(async () => {
  localStorage.clear();
  await i18n.changeLanguage('en');
});

afterEach(() => {
  delete window.sendToJava;
  delete window.updateCodexSubscriptionQuota;
});

function contextBar(supplier: SessionSupplierState, provider = 'codex') {
  return (
    <SessionSupplierContext.Provider value={supplier}>
      <ContextBar currentProvider={provider} />
    </SessionSupplierContext.Provider>
  );
}

function replyToPoll(command: string) {
  const [event, requestId] = command.split(':');
  expect(event).toBe('get_codex_subscription_quota');
  expect(requestId).toMatch(/^\d+$/);
  window.updateCodexSubscriptionQuota?.(JSON.stringify({
    status: 'ok',
    fetchedAt: 1_790_000_000_000,
    source: 'session_event',
    stale: true,
    planType: 'pro',
    windows: {
      fiveHour: { windowLabel: '5h', windowHours: 5, usedPercent: 30, resetsAt: 4_102_444_800_000, usedTokens: 0 },
      weekly: { windowLabel: 'weekly', windowHours: 168, usedPercent: 10, usedTokens: 0 },
    },
  }), requestId);
}

describe('ContextBar Codex quota', () => {
  it('waits for a Codex CLI-login binding and never polls for a managed supplier', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { rerender } = render(<ContextBar currentProvider="codex" />);
    expect(send).not.toHaveBeenCalled();

    rerender(contextBar({ ...session, supplierId: MANAGED, activeSupplierId: MANAGED }));
    expect(send).not.toHaveBeenCalled();

    rerender(contextBar(session));
    expect(send).toHaveBeenCalledOnce();
  });

  it('keeps the current turn’s quota until the managed supplier takes over', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { rerender } = render(contextBar(session));

    act(() => replyToPoll(send.mock.calls[0][0]));
    expect(screen.getByText('70%')).toBeTruthy();
    const tooltip = screen.getByRole('group').getAttribute('data-tooltip');
    expect(tooltip).toContain('Codex plan usage');
    expect(tooltip).toContain('PRO');
    expect(tooltip).toContain('Data may be outdated');

    rerender(contextBar({ ...session, busy: true, supplierId: MANAGED }));
    expect(screen.getByText('70%')).toBeTruthy();

    rerender(contextBar({ ...session, supplierId: MANAGED, activeSupplierId: MANAGED }));
    expect(screen.queryByText('70%')).toBeNull();

    rerender(contextBar(session));
    expect(send).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('70%')).toBeNull();
  });

  it('never polls codex usage for other providers', () => {
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    render(contextBar(session, 'gemini'));

    expect(send.mock.calls.some(([command]) => command.startsWith('get_codex_subscription_quota:'))).toBe(false);
  });

  it('remembers the Codex window across bindings without replacing the existing window preference', () => {
    localStorage.setItem(PLAN_USAGE_WINDOW_STORAGE_KEY, '5h');
    const send = vi.fn<(command: string) => void>();
    window.sendToJava = send;
    const { rerender } = render(contextBar(session));
    act(() => replyToPoll(send.mock.calls[0][0]));

    fireEvent.click(screen.getByRole('button', { name: /switch window/ }));
    expect(screen.getByText('90%')).toBeTruthy();
    expect(localStorage.getItem(PLAN_USAGE_WINDOW_STORAGE_KEY)).toBe('5h');

    rerender(contextBar({ ...session, bindingToken: 'binding-b' }));
    expect(screen.queryByText('90%')).toBeNull();
    act(() => replyToPoll(send.mock.calls[1][0]));
    expect(screen.getByText('90%')).toBeTruthy();
  });
});
