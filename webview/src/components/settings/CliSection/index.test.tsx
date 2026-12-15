import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import CliSection from './index';
import { CLI_TOOL_DEFINITIONS } from '../../../types/cliTool';
import {
  CLI_PROVIDER_VISIBILITY_KEY,
  getHiddenCliProviderIds,
} from '../../../utils/cliProviderVisibility';

const translations: Record<string, string> = {
  'settings.cli.listTitle': 'Local CLI tools',
  'settings.cli.summary': '{{installed}} / {{total}} installed',
  'settings.cli.moreComingSoon': 'More coming soon',
  'settings.cli.hint': 'hint',
  'settings.cli.refresh': 'Re-check',
  'settings.cli.retry': 'Retry',
  'settings.cli.loading': 'Loading',
  'settings.cli.loadFailed': 'Failed',
  'settings.cli.status.installed': 'Installed',
  'settings.cli.status.notInstalled': 'Not installed',
  'settings.cli.viewInstallGuide': 'Install guide',
  'settings.cli.howToInstall': 'Install guide',
  'settings.cli.visibility.hide': 'Hide in provider switcher',
  'settings.cli.visibility.show': 'Show in provider switcher',
  'settings.cli.copy': 'Copy',
  'settings.cli.copyPath': 'Copy path',
  'settings.cli.copied': 'Copied',
  'settings.cli.copyFailed': 'Copy failed',
  'settings.cli.tools.grok.name': 'Grok CLI',
  'settings.cli.tools.codex.name': 'Codex CLI',
  'settings.cli.tools.codex.description': 'Codex CLI detected locally',
  'settings.cli.tools.grok.description': 'Grok desc',
  'settings.cli.tools.kimi.name': 'Kimi CLI',
  'settings.cli.tools.kimi.description': 'Kimi desc',
  'settings.cli.tools.opencode.name': 'OpenCode',
  'settings.cli.tools.opencode.description': 'OpenCode desc',
  'settings.cli.tools.pi.name': 'PI CLI',
  'settings.cli.tools.pi.description': 'PI desc',
  'settings.cli.tools.omp.name': 'OMP CLI',
  'settings.cli.tools.omp.description': 'OMP desc',
  'settings.cli.tools.dsh.name': 'DeepSeek Harness',
  'settings.cli.tools.dsh.description': 'DSH desc',
  'settings.cli.tools.gemini.name': 'Antigravity CLI',
  'settings.cli.tools.gemini.description': 'Antigravity desc',
  'settings.cli.tools.devin.name': 'Devin CLI',
  'settings.cli.tools.devin.description': 'Devin desc',
  'settings.cli.dsh.groupTitle': 'DeepSeek Harness',
  'settings.cli.installDialog.title': 'Install {{name}}',
  'settings.cli.installDialog.lead': 'Lead {{name}} {{binary}}',
  'settings.cli.installDialog.stepOpenTerminal': 'Open terminal',
  'settings.cli.installDialog.stepRunCommand': 'Run command',
  'settings.cli.installDialog.stepVerify': 'Verify {{binary}}',
  'settings.cli.installDialog.stepReturn': 'Return',
  'settings.cli.installDialog.primaryCommand': 'Primary',
  'settings.cli.installDialog.windowsCommand': 'Windows',
  'settings.cli.installDialog.altCommand': 'Alt',
  'settings.cli.installDialog.openDocs': 'Docs',
  'settings.cli.tools.minimax.name': 'MiniMax Code',
  'settings.cli.tools.minimax.description': 'MiniMax desc',
  'settings.cli.tools.zcode.name': 'ZCode',
  'settings.cli.tools.zcode.description': 'ZCode desc',
  'common.close': 'Close',
  'common.gotIt': 'Got it',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) => {
      const template = translations[key] ?? key;
      if (!options) return template;
      return Object.entries(options).reduce(
        (result, [token, value]) => result.replace(`{{${token}}}`, value),
        template,
      );
    },
  }),
}));

vi.mock('../../shared/ProviderModelIcon', () => ({
  ProviderModelIcon: () => <span data-testid="provider-icon" />,
}));

vi.mock('./DshConnectionCard', () => ({
  default: () => <div data-testid="dsh-connection-card">DSH connection</div>,
}));

describe('CliSection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sendToJava = vi.fn();
    window.updateCliStatus = undefined;
    localStorage.removeItem(CLI_PROVIDER_VISIBILITY_KEY);
  });

  afterEach(() => {
    window.sendToJava = undefined;
    window.updateCliStatus = undefined;
  });

  it('requests CLI status on mount', async () => {
    render(<CliSection />);
    await waitFor(() => {
      expect(window.sendToJava).toHaveBeenCalledWith('get_cli_status:');
    });
  });

  it('renders installed and missing CLI tools from backend payload', async () => {
    render(<CliSection />);

    await act(async () => {
      window.updateCliStatus?.(JSON.stringify({
        grok: {
          id: 'grok',
          name: 'Grok CLI',
          binaryName: 'grok',
          installed: true,
          version: '1.2.3',
          path: '/Users/test/.grok/bin/grok',
        },
        kimi: {
          id: 'kimi',
          name: 'Kimi CLI',
          binaryName: 'kimi',
          installed: false,
        },
        opencode: {
          id: 'opencode',
          name: 'OpenCode',
          binaryName: 'opencode',
          installed: true,
          version: '0.9.0',
          path: '/usr/local/bin/opencode',
        },
        pi: {
          id: 'pi',
          name: 'PI CLI',
          binaryName: 'pi',
          installed: false,
        },
        omp: {
          id: 'omp',
          name: 'OMP CLI',
          binaryName: 'omp',
          installed: true,
          version: '17.2.14',
          path: '/home/test/.bun/bin/omp',
        },
        dsh: {
          id: 'dsh',
          name: 'DeepSeek Harness',
          binaryName: 'dsh',
          installed: true,
          version: '0.1',
          path: '/usr/local/bin/dsh',
        },
        gemini: {
          id: 'gemini',
          name: 'Antigravity CLI',
          binaryName: 'agy',
          installed: true,
          version: '1.1.22',
          path: '/Users/test/.local/bin/agy',
        },
        devin: {
          id: 'devin',
          name: 'Devin CLI',
          binaryName: 'devin',
          installed: true,
          path: '/Users/test/.local/bin/devin',
        },
      }));
    });

    expect(screen.getByText('Grok CLI')).toBeTruthy();
    expect(screen.getByText('Kimi CLI')).toBeTruthy();
    expect(screen.getByText('OpenCode')).toBeTruthy();
    expect(screen.getByText('PI CLI')).toBeTruthy();
    expect(screen.getByText('OMP CLI')).toBeTruthy();
    expect(screen.getByText('DeepSeek Harness')).toBeTruthy();
    expect(screen.getByText('Antigravity CLI')).toBeTruthy();
    expect(screen.getByText('/Users/test/.local/bin/agy')).toBeTruthy();
    expect(screen.getByText('v1.2.3')).toBeTruthy();
    expect(screen.getByText('/Users/test/.grok/bin/grok')).toBeTruthy();
    expect(screen.getByText('More coming soon')).toBeTruthy();

    // Installed and missing tools are split into two groups; tools without a
    // status entry (codex, minimax, zcode) count as missing.
    const installedGroup = screen.getByTestId('cli-installed-group');
    const missingGroup = screen.getByTestId('cli-missing-group');
    const installedNames = ['Grok CLI', 'OpenCode', 'OMP CLI', 'DeepSeek Harness', 'Antigravity CLI', 'Devin CLI'];
    expect(within(installedGroup).getByText(`Installed · ${installedNames.length}`)).toBeTruthy();
    expect(within(missingGroup).getByText(`Not installed · ${CLI_TOOL_DEFINITIONS.length - installedNames.length}`)).toBeTruthy();
    for (const name of installedNames) {
      expect(installedGroup.contains(screen.getByText(name))).toBe(true);
    }
    for (const name of ['Kimi CLI', 'PI CLI', 'Codex CLI']) {
      expect(missingGroup.contains(screen.getByText(name))).toBe(true);
    }

    // The DSH host connection is a sub-row of the DeepSeek Harness row.
    const harnessToggle = screen.getByRole('button', { name: /DeepSeek Harness/ });
    const harnessItem = harnessToggle.parentElement!.parentElement!;
    const connection = screen.getByTestId('dsh-connection-card');
    expect(harnessItem.contains(connection)).toBe(true);
    expect(harnessToggle.compareDocumentPosition(connection) & Node.DOCUMENT_POSITION_FOLLOWING)
      .toBe(Node.DOCUMENT_POSITION_FOLLOWING);

    // Review fix L1: the Gemini idle-reap field is mounted (and only mounted)
    // in the details of an installed Gemini CLI row — the webview half of
    // story 1.10's settings chain. Its own behavior lives in
    // GeminiIdleReapCard.test.tsx; here only the mount/placement wiring is pinned.
    expect(screen.queryByTestId('gemini-idle-reap-card')).toBeNull();
    const geminiToggle = screen.getByRole('button', { name: /Antigravity CLI/ });
    fireEvent.click(geminiToggle);
    const geminiDetails = document.getElementById(geminiToggle.getAttribute('aria-controls')!)!;
    expect(geminiDetails.contains(screen.getByTestId('gemini-idle-reap-card'))).toBe(true);
  });

  it('collapses and re-expands the not-installed group', async () => {
    render(<CliSection />);

    await act(async () => {
      window.updateCliStatus?.(JSON.stringify({
        grok: { id: 'grok', name: 'Grok CLI', binaryName: 'grok', installed: false },
      }));
    });

    const toggle = screen.getByRole('button', { name: `Not installed · ${CLI_TOOL_DEFINITIONS.length}` });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('Grok CLI')).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('Grok CLI')).toBeNull();
    expect(screen.queryByTestId('cli-installed-group')).toBeNull();

    fireEvent.click(toggle);
    expect(screen.getByText('Grok CLI')).toBeTruthy();
  });
  it('persists switcher visibility when the eye toggle is clicked', async () => {
    render(<CliSection />);

    await act(async () => {
      window.updateCliStatus?.(JSON.stringify({
        grok: {
          id: 'grok',
          name: 'Grok CLI',
          binaryName: 'grok',
          installed: true,
          version: '1.2.3',
        },
      }));
    });

    const grokRow = screen.getByText('Grok CLI').closest('div')!.parentElement!;
    const toggle = Array.from(grokRow.querySelectorAll('button')).find(
      (btn) => btn.getAttribute('aria-label') === 'Hide in provider switcher',
    )!;
    expect(toggle.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle);

    expect(getHiddenCliProviderIds()).toEqual(['grok']);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
    expect(toggle.getAttribute('aria-label')).toBe('Show in provider switcher');

    fireEvent.click(toggle);

    expect(getHiddenCliProviderIds()).toEqual([]);
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
  });

  it('hides the local host card until the DSH CLI is detected as installed', async () => {
    render(<CliSection />);

    await act(async () => {
      window.updateCliStatus?.(JSON.stringify({
        grok: { id: 'grok', name: 'Grok CLI', binaryName: 'grok', installed: false },
        kimi: { id: 'kimi', name: 'Kimi CLI', binaryName: 'kimi', installed: false },
        opencode: { id: 'opencode', name: 'OpenCode', binaryName: 'opencode', installed: false },
        pi: { id: 'pi', name: 'PI CLI', binaryName: 'pi', installed: false },
        omp: { id: 'omp', name: 'OMP CLI', binaryName: 'omp', installed: false },
        dsh: { id: 'dsh', name: 'DeepSeek Harness', binaryName: 'dsh', installed: false },
      }));
    });

    expect(screen.getByText('DeepSeek Harness')).toBeTruthy();
    expect(screen.queryByText('Install the CLI first')).toBeNull();
    expect(screen.queryByTestId('dsh-connection-card')).toBeNull();
    // Review fix L1 (negative half): no installed Gemini CLI → no reap field,
    // even with its row expanded.
    fireEvent.click(screen.getByRole('button', { name: /Antigravity CLI/ }));
    expect(screen.queryByTestId('gemini-idle-reap-card')).toBeNull();
  });

  it('does not show the local host card while CLI detection is still loading', async () => {
    render(<CliSection />);
    expect(screen.queryByTestId('dsh-connection-card')).toBeNull();
    expect(screen.getByText('Loading')).toBeTruthy();
  });

  it('opens install guide dialog without auto-installing', async () => {
    render(<CliSection />);

    await act(async () => {
      window.updateCliStatus?.(JSON.stringify({
        grok: { id: 'grok', name: 'Grok CLI', binaryName: 'grok', installed: false },
        kimi: { id: 'kimi', name: 'Kimi CLI', binaryName: 'kimi', installed: false },
        opencode: { id: 'opencode', name: 'OpenCode', binaryName: 'opencode', installed: false },
        pi: { id: 'pi', name: 'PI CLI', binaryName: 'pi', installed: false },
        omp: { id: 'omp', name: 'OMP CLI', binaryName: 'omp', installed: false },
      }));
    });

    const guideButtons = screen.getAllByText('Install guide');
    fireEvent.click(guideButtons[0]);

    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(screen.getByText('curl -fsSL https://chatgpt.com/codex/install.sh | sh')).toBeTruthy();
    expect(screen.getByText('powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"')).toBeTruthy();
    expect(screen.getByText('npm install -g @openai/codex')).toBeTruthy();
    // Never triggers install via Java bridge
    const calls = (window.sendToJava as ReturnType<typeof vi.fn>).mock.calls.map((c) => String(c[0]));
    expect(calls.every((c) => !c.includes('install'))).toBe(true);
  });

  it('opens the install dialog docs link in the system browser via the bridge', async () => {
    render(<CliSection />);

    await act(async () => {
      window.updateCliStatus?.(JSON.stringify({
        grok: { id: 'grok', name: 'Grok CLI', binaryName: 'grok', installed: false },
      }));
    });

    fireEvent.click(screen.getAllByText('Install guide')[0]);
    expect(await screen.findByRole('dialog')).toBeTruthy();

    fireEvent.click(screen.getByText('Docs'));
    expect(window.sendToJava).toHaveBeenCalledWith('open_browser_external:https://learn.chatgpt.com/docs/codex/cli#getting-started');
  });
});
