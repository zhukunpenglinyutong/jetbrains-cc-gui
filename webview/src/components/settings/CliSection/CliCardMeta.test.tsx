import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CliToolCard from './CliToolCard';
import DshConnectionCard from './DshConnectionCard';
import GeminiIdleReapCard from './GeminiIdleReapCard';
import { CLI_TOOL_DEFINITIONS } from '../../../types/cliTool';

const translations: Record<string, string> = {
  'common.expand': 'Expand',
  'common.collapse': 'Collapse',
  'settings.gemini.idleReapLabel': 'Stop silent turns automatically',
  'settings.gemini.idleReapHelp':
    'Ends a Gemini turn that has produced no output for this many minutes — usually a CLI stuck at an interactive prompt or a stalled backend.',
  'settings.gemini.idleReapDisabled': 'Disabled',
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
  });

  it('keeps single-line text non-interactive when it fits without extra details', () => {
    render(<GeminiIdleReapCard />);
    expect(screen.queryByRole('button', { name: /Expand/i })).toBeNull();
  });

  it('reveals an accessible expand toggle on overflow and toggles full wrapped description', () => {
    const { container } = render(<GeminiIdleReapCard />);
    const metaEl = container.querySelector('span[title*="Ends a Gemini turn"] > span') as HTMLSpanElement;
    expect(metaEl).toBeTruthy();

    setElementWidths(metaEl, 180, 420);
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
    const detailsPanel = document.getElementById(detailsId!);
    expect(detailsPanel?.textContent).toContain('Ends a Gemini turn that has produced no output');

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(document.getElementById(detailsId!)).toHaveProperty('hidden', true);
  });

  it('supports expanding uninstalled tool descriptions when truncated (e.g. MiniMax Code)', () => {
    const minimax = CLI_TOOL_DEFINITIONS.find((item) => item.id === 'minimax')!;
    const { container } = render(
      <CliToolCard
        tool={minimax}
        status={{ id: 'minimax', name: 'MiniMax Code', binaryName: 'minimax / mcode', installed: false }}
        onOpenInstall={vi.fn()}
        onOpenDocs={vi.fn()}
        switcherHidden={false}
        onToggleSwitcherVisibility={vi.fn()}
      />,
    );

    const metaEl = container.querySelector('span[title*="MiniMax terminal coding agent"] > span') as HTMLSpanElement;
    setElementWidths(metaEl, 160, 390);
    act(() => {
      observerCallback?.(
        [{ target: metaEl } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });

    const toggle = screen.getByRole('button', { name: /Expand:/i });
    fireEvent.click(toggle);

    const detailsId = toggle.getAttribute('aria-controls')!;
    expect(document.getElementById(detailsId)?.textContent).toContain(
      'Requires Node.js 22.19+ / 24+ (not 23); commands: minimax / mcode',
    );
  });

  it('lets users expand installed CLI cards to inspect both description and full binary path', () => {
    const codex = CLI_TOOL_DEFINITIONS.find((item) => item.id === 'codex')!;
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
        onOpenInstall={vi.fn()}
        onOpenDocs={vi.fn()}
        switcherHidden={false}
        onToggleSwitcherVisibility={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', { name: /Expand:/i });
    fireEvent.click(toggle);

    const detailsId = toggle.getAttribute('aria-controls')!;
    const details = document.getElementById(detailsId);
    expect(details?.textContent).toContain('Detect the installed Codex CLI. Chat uses app-server.');
    expect(details?.textContent).toContain('/home/homolo/.local/bin/codex');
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

    const grok = CLI_TOOL_DEFINITIONS.find((item) => item.id === 'grok')!;
    const { unmount } = render(
      <>
        <GeminiIdleReapCard />
        <CliToolCard
          tool={grok}
          status={{ id: 'grok', name: 'Grok CLI', binaryName: 'grok', installed: false }}
          onOpenInstall={vi.fn()}
          onOpenDocs={vi.fn()}
          switcherHidden={false}
          onToggleSwitcherVisibility={vi.fn()}
        />
      </>,
    );

    expect(observerInstances).toBe(1);
    // Compact viewport exposes expand triggers even when JSDOM widths are 0.
    matchesCompact = true;
    act(() => {
      mediaListener?.({ matches: true } as MediaQueryListEvent);
    });
    const toggles = screen.getAllByRole('button', { name: /Expand:/i });
    expect(toggles).toHaveLength(2);

    const focused = screen.getByRole('button', { name: 'Expand: Stop silent turns automatically' });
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
