import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CliToolCard from './CliToolCard';
import DshConnectionCard from './DshConnectionCard';
import { CLI_TOOL_DEFINITIONS } from '../../../types/cliTool';

const translations: Record<string, string> = {
  'common.expand': 'Expand',
  'common.collapse': 'Collapse',
  'settings.cli.tools.minimax.name': 'MiniMax Code',
  'settings.cli.tools.minimax.description':
    'MiniMax terminal coding agent. Requires Node.js 22.19+ / 24+ (not 23); commands: minimax / mcode',
  'settings.cli.tools.codex.name': 'Codex CLI',
  'settings.cli.tools.codex.description': 'Detect the installed Codex CLI. Chat uses app-server.',
  'settings.cli.status.installed': 'Installed',
  'settings.cli.status.notInstalled': 'Not installed',
  'settings.cli.viewInstallGuide': 'Install guide',
  'settings.cli.howToInstall': 'View install guide',
  'settings.cli.installDialog.openDocs': 'Open official docs',
  'settings.cli.visibility.hide': 'Hide in provider switcher',
  'settings.cli.visibility.show': 'Show in provider switcher',
  'settings.cli.dsh.groupTitle': 'DeepSeek Harness',
  'settings.cli.dsh.cardTitle': 'Local host',
  'settings.cli.dsh.rowHint': 'Start or adopt the local dsh web host',
  'settings.cli.dsh.hint':
    'One persistent local dsh web host serves all sessions; the plugin adopts a running host instead of spawning a second one.',
  'settings.cli.dsh.state.checking': 'Checking…',
  'settings.cli.dsh.state.notInstalled': 'Not installed',
  'settings.cli.dsh.state.notRunning': 'Not running',
  'settings.cli.dsh.state.connected': 'Connected',
  'settings.cli.dsh.startHost': 'Start host',
  'settings.cli.dsh.moreActions': 'More',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => translations[key] ?? key,
  }),
}));

vi.mock('../../shared/ProviderModelIcon', () => ({
  ProviderModelIcon: () => <span data-testid="provider-icon" />,
}));

function setElementWidths(el: HTMLElement, clientWidth: number, scrollWidth: number) {
  Object.defineProperty(el, 'clientWidth', { configurable: true, value: clientWidth });
  Object.defineProperty(el, 'scrollWidth', { configurable: true, value: scrollWidth });
}

describe('CLI card expandable descriptions', () => {
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalMatchMedia = window.matchMedia;

  let observerInstances = 0;
  let observedTargets = new Set<Element>();
  let observerCallback: ResizeObserverCallback | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    window.sendToJava = vi.fn();
    window.updateDshStatus = undefined;
    observerInstances = 0;
    observedTargets = new Set<Element>();
    observerCallback = null;

    class MockResizeObserver implements ResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observerInstances += 1;
        observerCallback = cb;
      }

      observe(target: Element) {
        observedTargets.add(target);
      }

      unobserve(target: Element) {
        observedTargets.delete(target);
      }

      disconnect() {
        observedTargets.clear();
      }
    }

    globalThis.ResizeObserver = MockResizeObserver;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  });

  afterEach(() => {
    globalThis.ResizeObserver = originalResizeObserver;
    window.matchMedia = originalMatchMedia;
    window.sendToJava = undefined;
    window.updateDshStatus = undefined;
  });

  const connectedHost = {
    success: true,
    installed: true,
    origin: 'http://127.0.0.1:8787',
    hostRunning: true,
    ownership: 'spawned',
    describe: { provider: 'deepseek', model: 'v3' },
    settings: { autoStart: true },
  };

  const pushHostStatus = () => {
    act(() => {
      window.updateDshStatus?.(JSON.stringify(connectedHost));
    });
  };

  it('keeps single-line text non-interactive when it fits without extra details', () => {
    render(<DshConnectionCard nested />);
    pushHostStatus();
    expect(screen.queryByRole('button', { name: /Expand/i })).toBeNull();
  });

  it('reveals an accessible expand toggle on overflow and toggles full wrapped description', () => {
    const { container } = render(<DshConnectionCard nested />);
    pushHostStatus();
    const metaEl = container.querySelector('span[title*="127.0.0.1"] > span') as HTMLSpanElement;
    expect(metaEl).toBeTruthy();

    setElementWidths(metaEl, 80, 260);
    act(() => {
      observerCallback?.(
        [{ target: metaEl } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    const toggle = screen.getByRole('button', { name: /Expand:/i });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    const detailsId = toggle.getAttribute('aria-controls');
    expect(detailsId).toBeTruthy();
    expect(document.getElementById(detailsId!)).toHaveProperty('hidden', true);

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(document.getElementById(detailsId!)?.textContent).toContain('http://127.0.0.1:8787 · deepseek/v3');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(detailsId!)).toHaveProperty('hidden', true);
  });

  it('lets users expand an uninstalled tool row to read its full requirements (e.g. MiniMax Code)', () => {
    const minimax = CLI_TOOL_DEFINITIONS.find((item) => item.id === 'minimax')!;
    const onOpenDocs = vi.fn();
    render(
      <CliToolCard
        tool={minimax}
        status={{ id: 'minimax', name: 'MiniMax Code', binaryName: 'minimax / mcode', installed: false }}
        onOpenInstall={vi.fn()}
        onOpenDocs={onOpenDocs}
        switcherHidden={false}
        onToggleSwitcherVisibility={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: /MiniMax Code/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);

    const details = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(details?.textContent).toContain('Requires Node.js 22.19+ / 24+ (not 23); commands: minimax / mcode');
    // A missing tool keeps the install guide in the row, so details only add the docs link.
    expect(screen.queryByRole('button', { name: 'View install guide' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open official docs' }));
    expect(onOpenDocs).toHaveBeenCalledWith(minimax.docsUrl);
  });

  it('lets users expand installed CLI rows to inspect description, full binary path and links', () => {
    const codex = CLI_TOOL_DEFINITIONS.find((item) => item.id === 'codex')!;
    const onOpenInstall = vi.fn();
    render(
      <CliToolCard
        tool={codex}
        status={{
          id: 'codex',
          name: 'Codex CLI',
          binaryName: 'codex',
          installed: true,
          version: '0.172.0',
          path: '/home/homolo/.local/bin/codex',
        }}
        onOpenInstall={onOpenInstall}
        onOpenDocs={vi.fn()}
        switcherHidden={false}
        onToggleSwitcherVisibility={vi.fn()}
        extraDetails={<div data-testid="extra-setting" />}
      />,
    );

    expect(screen.queryByTestId('extra-setting')).toBeNull();
    const toggle = screen.getByRole('button', { name: /Codex CLI/ });
    fireEvent.click(toggle);

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    const details = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(details?.textContent).toContain('Detect the installed Codex CLI. Chat uses app-server.');
    expect(details?.textContent).toContain('/home/homolo/.local/bin/codex');
    expect(details?.contains(screen.getByTestId('extra-setting'))).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'View install guide' }));
    expect(onOpenInstall).toHaveBeenCalledWith('codex');
  });

  it('lets nested DshConnectionCard expand to read the full host adoption explanation', () => {
    render(<DshConnectionCard nested />);
    const toggle = screen.getByRole('button', { name: /Expand:/i });
    fireEvent.click(toggle);

    const detailsId = toggle.getAttribute('aria-controls')!;
    expect(document.getElementById(detailsId)?.textContent).toContain(
      'One persistent local dsh web host serves all sessions',
    );
  });

  it('shares one ResizeObserver across multiple cards and enables expand on compact <=560px viewports', () => {
    let mediaListener: ((event: MediaQueryListEvent) => void) | null = null;
    let matchesCompact = false;
    const removeEventListener = vi.fn();

    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      get matches() {
        return matchesCompact;
      },
      media: query,
      onchange: null,
      addEventListener: vi.fn((_event: string, cb: (e: MediaQueryListEvent) => void) => {
        mediaListener = cb;
      }),
      removeEventListener,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const { unmount } = render(
      <>
        <DshConnectionCard nested />
        <DshConnectionCard nested />
      </>,
    );
    pushHostStatus();

    expect(observerInstances).toBe(1);
    expect(observedTargets.size).toBe(2);
    // Compact viewport exposes expand triggers even when JSDOM widths are 0.
    matchesCompact = true;
    act(() => {
      mediaListener?.({ matches: true } as MediaQueryListEvent);
    });
    const toggles = screen.getAllByRole('button', { name: /Expand:/i });
    expect(toggles).toHaveLength(2);

    const focused = toggles[0];
    act(() => focused.focus());
    matchesCompact = false;
    act(() => {
      mediaListener?.({ matches: false } as MediaQueryListEvent);
    });
    expect(document.activeElement).toBe(focused);
    expect(screen.getAllByRole('button', { name: /Expand:/i })).toHaveLength(1);
    act(() => focused.blur());
    expect(screen.queryAllByRole('button', { name: /Expand:/i })).toHaveLength(0);

    unmount();
    expect(removeEventListener).toHaveBeenCalledTimes(1);
    expect(observedTargets.size).toBe(0);
  });
});
