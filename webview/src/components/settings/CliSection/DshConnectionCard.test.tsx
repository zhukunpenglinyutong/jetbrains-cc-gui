import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openBrowser } from '../../../utils/bridge';
import DshConnectionCard from './DshConnectionCard';

const translations: Record<string, string> = {
  'common.retry': 'Retry',
  'settings.cli.dsh.groupTitle': 'DeepSeek Harness',
  'settings.cli.dsh.cardTitle': 'Local host',
  'settings.cli.dsh.rowHint': 'Start or adopt the local dsh web host',
  'settings.cli.dsh.hint': 'Persistent local host',
  'settings.cli.dsh.state.checking': 'Checking…',
  'settings.cli.dsh.state.notInstalled': 'Not installed',
  'settings.cli.dsh.state.notRunning': 'Not running',
  'settings.cli.dsh.state.connectionFailed': 'Connection failed',
  'settings.cli.dsh.state.connected': 'Connected',
  'settings.cli.dsh.adopted': 'adopted',
  'settings.cli.dsh.adoptedHint': 'Adopted an already-running host',
  'settings.cli.dsh.openWebUi': 'Open DSH Web UI',
  'settings.cli.dsh.startHost': 'Start host',
  'settings.cli.dsh.stopHost': 'Stop host (plugin-spawned only)',
  'settings.cli.dsh.autoStart': 'Auto-start when needed',
  'settings.cli.dsh.moreActions': 'More',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
  }),
}));

vi.mock('../../../utils/bridge', () => ({
  openBrowser: vi.fn(),
}));

const connectedPayload = {
  success: true,
  installed: true,
  version: '0.1.1',
  origin: 'http://127.0.0.1:8787',
  hostRunning: true,
  ownership: 'spawned' as const,
  describe: { provider: 'deepseek', model: 'v3' },
  settings: { autoStart: true },
};

describe('DshConnectionCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sendToJava = vi.fn();
    window.updateDshStatus = undefined;
  });

  afterEach(() => {
    window.sendToJava = undefined;
    window.updateDshStatus = undefined;
  });

  const pushStatus = (payload: Record<string, unknown>) => {
    act(() => {
      window.updateDshStatus?.(JSON.stringify(payload));
    });
  };

  it('requests host status on mount', () => {
    render(<DshConnectionCard nested />);
    expect(window.sendToJava).toHaveBeenCalledWith('get_dsh_status');
  });

  it('renders as the host sub-row so its label lines up with the DSH tool name', () => {
    render(<DshConnectionCard nested />);
    expect(screen.getByTestId('dsh-host-card').className).toMatch(/hostRow/);
  });

  it('keeps globe, stop, and auto-start inside the more menu while connected', () => {
    render(<DshConnectionCard nested />);
    pushStatus(connectedPayload);

    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.queryByText('Open DSH Web UI')).toBeNull();
    expect(screen.queryByText('Stop host (plugin-spawned only)')).toBeNull();
    expect(screen.queryByText('Auto-start when needed')).toBeNull();
    expect(screen.queryByLabelText('Open DSH Web UI')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));

    expect(screen.getByTestId('dsh-more-menu')).toBeTruthy();
    expect(screen.getByText('Open DSH Web UI')).toBeTruthy();
    expect(screen.getByText('Stop host (plugin-spawned only)')).toBeTruthy();
    expect(screen.getByRole('checkbox', { name: 'Auto-start when needed' })).toBeTruthy();
  });

  it('opens the web UI and stops a spawned host from the more menu', () => {
    render(<DshConnectionCard nested />);
    pushStatus(connectedPayload);

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open DSH Web UI' }));
    expect(openBrowser).toHaveBeenCalledWith('http://127.0.0.1:8787');
    expect(screen.queryByTestId('dsh-more-menu')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop host (plugin-spawned only)' }));
    expect(window.sendToJava).toHaveBeenCalledWith('stop_dsh_host');

    pushStatus({ success: true, stopped: true, hostRunning: false });
    expect(screen.getByText('Not running')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Start host' })).toBeTruthy();
    expect(screen.queryByText(/deepseek\/v3/)).toBeNull();
  });

  it('keeps the CLI version on a failed start and clears the error when retry adopts a host', () => {
    render(<DshConnectionCard />);
    pushStatus({ success: true, installed: true, version: '0.3.0-rc.4', hostRunning: false });
    fireEvent.click(screen.getByRole('button', { name: 'Start host' }));

    const error = 'dsh HTTP 404: not found';
    pushStatus({ success: false, provider: 'dsh', error });
    expect(screen.getByText('Connection failed')).toBeTruthy();
    expect(screen.getByText(error)).toBeTruthy();
    expect(screen.getByText('v0.3.0-rc.4')).toBeTruthy();
    expect(screen.queryByText('Not installed')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(window.sendToJava).toHaveBeenLastCalledWith('start_dsh_host');
    pushStatus({
      success: true,
      hostRunning: true,
      origin: connectedPayload.origin,
      ownership: 'adopted',
      describe: connectedPayload.describe,
    });
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('· adopted')).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
  });

  it('rechecks a failed status probe without starting a host', () => {
    render(<DshConnectionCard nested />);
    pushStatus({ success: true, installed: true, hostRunning: false, error: 'DSH rejected the cookie' });
    expect(screen.getByText('Connection failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(window.sendToJava).toHaveBeenLastCalledWith('get_dsh_status');
  });

  it('rechecks the host after a failed stop without restarting it', () => {
    render(<DshConnectionCard nested />);
    pushStatus(connectedPayload);
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    fireEvent.click(screen.getByRole('button', { name: 'Stop host (plugin-spawned only)' }));
    pushStatus({ success: false, stopped: false, error: 'Could not stop host' });
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(window.sendToJava).toHaveBeenLastCalledWith('get_dsh_status');
  });

  it('disables startup when the CLI is explicitly missing but still shows an adopted host', () => {
    render(<DshConnectionCard nested />);
    pushStatus({ success: true, installed: false, hostRunning: false });
    expect(screen.getByText('Not installed')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start host' })).toBeNull();

    pushStatus({ ...connectedPayload, installed: false, ownership: 'adopted' });
    expect(screen.getByText('Connected')).toBeTruthy();
  });

  it('toggles auto-start from the more menu without closing it', () => {
    render(<DshConnectionCard nested />);
    pushStatus({ ...connectedPayload, settings: { autoStart: true } });

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    const checkbox = screen.getByRole('checkbox');
    expect((checkbox as HTMLInputElement).checked).toBe(true);

    fireEvent.click(checkbox);
    expect(window.sendToJava).toHaveBeenCalledWith('save_dsh_settings:{"autoStart":false}');
    expect(screen.getByTestId('dsh-more-menu')).toBeTruthy();
    expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false);
  });

  it('keeps start host as a primary action when the host is not running', () => {
    render(<DshConnectionCard nested />);
    pushStatus({
      success: true,
      installed: true,
      hostRunning: false,
      settings: { autoStart: false },
    });

    expect(screen.getByText('Start host')).toBeTruthy();
    expect(screen.queryByText('Open DSH Web UI')).toBeNull();
    expect(screen.queryByText('Stop host (plugin-spawned only)')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('checkbox', { name: 'Auto-start when needed' })).toBeTruthy();
    expect(screen.queryByText('Open DSH Web UI')).toBeNull();
  });

  it('closes the more menu on outside click and Escape', () => {
    render(<DshConnectionCard nested />);
    pushStatus(connectedPayload);

    const moreButton = screen.getByRole('button', { name: 'More' });
    fireEvent.click(moreButton);
    expect(screen.getByTestId('dsh-more-menu')).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByTestId('dsh-more-menu')).toBeNull();

    fireEvent.click(moreButton);
    expect(screen.getByTestId('dsh-more-menu')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('dsh-more-menu')).toBeNull();
    expect(document.activeElement).toBe(moreButton);
  });

  it('hides stop when the plugin only adopted an existing host', () => {
    render(<DshConnectionCard nested />);
    pushStatus({ ...connectedPayload, ownership: 'adopted' });

    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByText('Open DSH Web UI')).toBeTruthy();
    expect(screen.queryByText('Stop host (plugin-spawned only)')).toBeNull();
  });
});
