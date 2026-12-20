import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CLI_TOOL_DEFINITIONS } from '../../types/cliTool';
import { CliUpdateProvider, INSTALL_DEADLINE_MS } from './CliUpdateProvider';
import { CliUpdateControl, CliUpdateNotice } from './index';
import { CHECK_DEADLINE_MS, setAutoChecks } from './useCliUpdate';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key === 'common.seconds' ? 's' : key }) }));

const send = vi.fn();
const check = () => {
  act(() => vi.advanceTimersByTime(1500));
  const message = send.mock.calls.at(-1)?.[0] as string;
  expect(message).toMatch(/^check_cli_update:/);
  return JSON.parse(message.slice('check_cli_update:'.length));
};
function reply(request: unknown, latestVersion = '0.177.4', updateAvailable = true) {
  act(() => window.onCliUpdateCheck?.(JSON.stringify({
    ...(request as object),
    result: { currentVersion: '0.177.1', latestVersion, updateAvailable, homebrew: true },
  })));
}

function Notice({ provider, busy, sessionId = 'session-1' }: { provider: string; busy: boolean; sessionId?: string }) {
  return (
    <CliUpdateProvider provider={provider} busy={busy} sessionId={sessionId} chat>
      <CliUpdateNotice onOpenSettings={vi.fn()} />
    </CliUpdateProvider>
  );
}
const openMenu = () => fireEvent.click(screen.getByLabelText('settings.cli.update.more'));
const installs = () => send.mock.calls.map(([message]) => message as string)
  .filter(value => value.startsWith('install_cli_update:')).map(value => JSON.parse(value.slice('install_cli_update:'.length)));

beforeEach(() => {
  vi.useFakeTimers();
  send.mockClear();
  window.sendToJava = send;
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
  window.sendToJava = undefined;
  localStorage.clear();
});

describe('CLI updates', () => {
  it('offers a deferred update while busy and ignores stale replies after switching providers', () => {
    const view = render(<Notice provider="codex" busy />);
    const request = check();
    expect(request).toMatchObject({ id: 'codex', manual: false });
    reply(request);
    expect(screen.getByText('settings.cli.update.after')).toBeTruthy();
    view.rerender(<Notice provider="codex" busy={false} />);
    expect(screen.getByRole('status').textContent).toContain('0.177.4');
    expect(send).toHaveBeenCalledTimes(1);
    view.rerender(<Notice provider="pi" busy={false} />);
    const second = check();
    view.rerender(<Notice provider="codex" busy={false} />);
    const third = check();
    reply(second);
    reply({ ...third, id: 'pi' });
    expect(screen.queryByRole('complementary')).toBeNull();
    reply(third, '0.177.1', false);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('snoozes only this release for a day, then allows skipping it across reloads', () => {
    const mount = () => render(<Notice provider="codex" busy={false} />);
    const first = mount();
    reply(check());
    fireEvent.click(screen.getByLabelText('settings.cli.update.later'));
    expect(screen.queryByRole('complementary')).toBeNull();
    first.unmount();
    const second = mount();
    reply(check());
    expect(screen.queryByRole('complementary')).toBeNull();
    act(() => {
      vi.advanceTimersByTime(24 * 60 * 60 * 1000);
      window.dispatchEvent(new Event('focus'));
    });
    reply(check());
    openMenu();
    fireEvent.click(screen.getByText('settings.cli.update.skip'));
    second.unmount();
    const third = mount();
    reply(check());
    expect(screen.queryByRole('complementary')).toBeNull();
    third.rerender(<Notice provider="pi" busy={false} />);
    reply(check());
    expect(screen.getByRole('status').textContent).toContain('0.177.4');
    third.rerender(<Notice provider="codex" busy={false} />);
    reply(check(), '0.177.5');
    expect(screen.getByRole('status').textContent).toContain('0.177.5');
  });

  it('throttles local refresh on focus and clears the notice after an external update', () => {
    render(<Notice provider="codex" busy={false} />);
    reply(check());
    act(() => window.dispatchEvent(new Event('focus')));
    expect(send).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(30_000);
      window.dispatchEvent(new Event('focus'));
    });
    expect(send).toHaveBeenCalledTimes(2);
    reply(check(), '0.177.4', false);
    expect(screen.queryByRole('complementary')).toBeNull();
  });

  it('does not keep probing a skipped release on every focus', () => {
    render(<Notice provider="codex" busy={false} />);
    reply(check());
    openMenu();
    fireEvent.click(screen.getByText('settings.cli.update.skip'));
    act(() => {
      vi.advanceTimersByTime(60_000);
      window.dispatchEvent(new Event('focus'));
    });
    expect(send).toHaveBeenCalledTimes(1);
    act(() => vi.advanceTimersByTime(6 * 60 * 60 * 1000 - 60_000));
    expect(send).toHaveBeenCalledTimes(2);
    reply(check(), '0.177.5');
    expect(screen.getByRole('status').textContent).toContain('0.177.5');
  });

  it('never checks unsupported tools, and disabled reminders still allow a manual retry', () => {
    const view = render(<Notice provider="gemini" busy={false} />);
    act(() => vi.advanceTimersByTime(2000));
    act(() => setAutoChecks(false));
    view.rerender(<Notice provider="codex" busy={false} />);
    act(() => vi.advanceTimersByTime(2000));
    expect(send).not.toHaveBeenCalled();
    view.rerender(<CliUpdateControl tool={CLI_TOOL_DEFINITIONS.find(tool => tool.id === 'codex')!} />);
    fireEvent.click(screen.getByText('settings.cli.update.check'));
    const stale = check();
    expect(stale.manual).toBe(true);
    // The IDE may spend 40 s on the Homebrew catalog alone.
    act(() => vi.advanceTimersByTime(45_000));
    expect(screen.queryByRole('status')).toBeNull();
    act(() => vi.advanceTimersByTime(CHECK_DEADLINE_MS - 45_000));
    expect(screen.getByRole('status').textContent).toContain('settings.cli.update.failed');
    fireEvent.click(screen.getByText('settings.cli.update.check'));
    reply(stale);
    expect(screen.queryByRole('status')).toBeNull();
    reply(check());
    expect(screen.getByText('settings.cli.update.how')).toBeTruthy();
  });

  it('waits for sustained idle, can cancel, and never carries a queued update into a different session', () => {
    const view = render(<Notice provider="codex" busy />);
    reply(check());
    fireEvent.click(screen.getByText('settings.cli.update.after'));
    act(() => vi.advanceTimersByTime(10_000));
    expect(installs()).toHaveLength(0);
    fireEvent.click(screen.getByText('settings.cli.update.cancelQueue'));
    view.rerender(<Notice provider="codex" busy={false} />);
    act(() => vi.advanceTimersByTime(2000));
    expect(installs()).toHaveLength(0);
    view.rerender(<Notice provider="codex" busy />);
    fireEvent.click(screen.getByText('settings.cli.update.after'));
    view.rerender(<Notice provider="codex" busy={false} sessionId="different" />);
    act(() => vi.advanceTimersByTime(2000));
    expect(installs()).toHaveLength(0);
    expect(screen.getByText('settings.cli.update.now')).toBeTruthy();
  });

  it('installs only the offered version after idle and ignores mismatched progress messages', () => {
    const view = render(<Notice provider="codex" busy />);
    reply(check());
    fireEvent.click(screen.getByText('settings.cli.update.after'));
    view.rerender(<Notice provider="codex" busy={false} />);
    act(() => vi.advanceTimersByTime(350));
    view.rerender(<Notice provider="codex" busy />);
    act(() => vi.advanceTimersByTime(1000));
    expect(installs()).toHaveLength(0);
    view.rerender(<Notice provider="codex" busy={false} />);
    act(() => vi.advanceTimersByTime(500));
    expect(installs()).toEqual([{ id: 'codex', requestId: expect.any(String), currentVersion: '0.177.1', latestVersion: '0.177.4' }]);
    const notify = (status: string, id = 'codex') => act(() => window.onCliUpdateInstall?.(JSON.stringify({
      ...installs()[0], status, id, version: '0.177.4',
    })));
    notify('updated', 'pi');
    notify('installing', 'pi');
    expect(screen.getByText('settings.cli.update.checking')).toBeTruthy();
    notify('installing');
    expect(screen.getByText('settings.cli.update.installing')).toBeTruthy();
    notify('verifying');
    notify('installing');
    expect(screen.getByText('settings.cli.update.verifying')).toBeTruthy();
    notify('updated');
    expect(screen.getByText('settings.cli.update.updated')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('common.close'));
    expect(screen.queryByRole('complementary')).toBeNull();
    expect(installs()).toHaveLength(1);
  });

  it('times actual stages, freezes a failed attempt and starts retry from zero', () => {
    render(<Notice provider="codex" busy={false} />);
    reply(check());
    fireEvent.click(screen.getByText('settings.cli.update.now'));
    const notify = (status: string) => act(() => window.onCliUpdateInstall?.(JSON.stringify({ ...installs()[0], status })));
    act(() => vi.advanceTimersByTime(2000));
    notify('installing');
    act(() => vi.advanceTimersByTime(3000));
    notify('installing');
    fireEvent.click(screen.getByText('settings.cli.update.installing'));
    const panel = screen.getByRole('dialog');
    expect(panel.textContent).toContain('2s');
    expect(panel.textContent).toContain('3s');
    expect(screen.getByText('5s')).toBeTruthy();
    notify('failed');
    act(() => vi.advanceTimersByTime(5000));
    expect(panel.textContent).toContain('3s');
    expect(screen.queryByRole('progressbar')).toBeNull();
    fireEvent.click(screen.getByText('settings.cli.retry'));
    notify('verifying');
    expect(screen.getByText('settings.cli.update.checking')).toBeTruthy();
    expect(screen.queryByText('5s')).toBeNull();
    expect(screen.getByText('0s', { selector: 'button > span' })).toBeTruthy();
    expect(installs()).toHaveLength(2);
  });

  it('requires an explicit retry and rechecks changed installations', () => {
    render(<Notice provider="codex" busy={false} />);
    reply(check());
    fireEvent.click(screen.getByText('settings.cli.update.now'));
    const first = installs()[0];
    act(() => window.onCliUpdateInstall?.(JSON.stringify({ ...first, status: 'busy' })));
    expect(screen.getByText('settings.cli.update.busy')).toBeTruthy();
    fireEvent.click(screen.getByText('settings.cli.retry'));
    act(() => window.onCliUpdateInstall?.(JSON.stringify({ ...first, status: 'failed' })));
    expect(screen.getByRole('progressbar')).toBeTruthy();
    act(() => window.onCliUpdateInstall?.(JSON.stringify({ ...installs()[1], status: 'changed' })));
    fireEvent.click(screen.getByText('settings.cli.update.check'));
    expect(check().manual).toBe(true);
    expect(installs()).toHaveLength(2);
  });

  it('offers instructions only for unidentified installations, and can turn reminders off', () => {
    render(<Notice provider="codex" busy={false} />);
    const request = check();
    act(() => window.onCliUpdateCheck?.(JSON.stringify({
      ...request, result: { currentVersion: '1.0.0', latestVersion: '1.0.1', updateAvailable: true, homebrew: false },
    })));
    expect(screen.getByText('settings.cli.update.how')).toBeTruthy();
    expect(screen.queryByText('settings.cli.update.now')).toBeNull();
    openMenu();
    fireEvent.click(screen.getByText('settings.cli.update.disable'));
    expect(screen.queryByRole('complementary')).toBeNull();
    act(() => vi.advanceTimersByTime(24 * 60 * 60 * 1000));
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('does not restart an expired install or keep a successful job over the next release', () => {
    render(<Notice provider="codex" busy={false} />);
    reply(check());
    fireEvent.click(screen.getByText('settings.cli.update.now'));
    // A slow download can legitimately take minutes; the old 4-minute deadline reported it as failed.
    act(() => vi.advanceTimersByTime(15 * 60_000));
    expect(screen.getByRole('progressbar')).toBeTruthy();
    act(() => vi.advanceTimersByTime(INSTALL_DEADLINE_MS - 15 * 60_000));
    expect(screen.getByText('settings.cli.update.updateFailed')).toBeTruthy();
    expect(installs()).toHaveLength(1);
    fireEvent.click(screen.getByText('settings.cli.retry'));
    act(() => window.onCliUpdateInstall?.(JSON.stringify({ ...installs()[1], status: 'updated', version: '0.177.4' })));
    act(() => vi.advanceTimersByTime(10_000));
    expect(screen.queryByRole('complementary')).toBeNull();
    reply(check(), '0.177.5');
    expect(screen.getByRole('status').textContent).toContain('0.177.5');
  });
});
