import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { HistoryData } from '../../types';
import { sendBridgeEvent } from '../../utils/bridge';
import HistoryView from './HistoryView';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      const translations: Record<string, string> = {
        'history.totalSessions': `${options?.count} sessions · ${options?.total} messages`,
        'history.totalSessionsOnly': `${options?.count} sessions`,
        'history.messageCount': `${options?.count} messages`,
        'history.messageCountUnknown': 'Message count unavailable',
        'history.selectMode': 'Select',
        'history.exitSelectMode': 'Exit selection',
        'history.selectedSessions': `${options?.count} selected`,
        'history.selectAll': 'Select all',
        'history.clearSelection': 'Clear',
        'history.deleteSelected': 'Delete selected',
        'history.confirmDeleteSelected': 'Confirm Delete',
        'history.deleteSelectedMessage': `Delete ${options?.count} selected sessions?`,
        'history.selectSession': 'Select session',
        'history.selectSessionWithTitle': `Select ${String(options?.title ?? '')}`,
        'history.searchPlaceholder': 'Search session titles...',
        'history.deepSearchTooltip': 'Deep Search',
        'history.regenerateTitle': 'Regenerate title from conversation',
        'history.titleRegenerated': 'Title regenerated',
        'history.titleRegenerateFailed.generic': 'Title regeneration failed',
        'history.titleRegenerateFailed.emptySession': 'No conversation content',
        'history.titleRegenerateFailed.disabled': 'AI title generation disabled',
        'history.titleRegenerateFailed.sessionNotFound': 'Session file not found',
        'history.titleRegenerateFailed.generationFailed': 'Title generation failed',
        'history.favoriteSession': 'Favorite session',
        'history.unfavoriteSession': 'Unfavorite session',
        'history.convertToCliSession': 'Convert to CLI session',
        'history.convertButton': 'Convert',
        'history.confirmConvert': 'Convert to CLI?',
        'history.convertConfirmMessage': 'This changes the entrypoint.',
        'common.cancel': 'Cancel',
        'common.delete': 'Delete',
      };
      return translations[key] ?? key;
    },
  }),
}));

vi.mock('../shared/ProviderModelIcon', () => ({
  ProviderModelIcon: () => <span data-testid="provider-icon" />,
}));

vi.mock('../../utils/bridge', () => ({
  sendBridgeEvent: vi.fn(),
}));

vi.mock('../../utils/copyUtils', () => ({
  copyToClipboard: vi.fn(async () => true),
}));

const fixtureTime = Date.now();
const historyData: HistoryData = {
  success: true,
  total: 10,
  sessions: [
    {
      sessionId: 'session-one',
      title: 'First session',
      messageCount: 4,
      lastTimestamp: new Date(fixtureTime).toISOString(),
      provider: 'claude',
    },
    {
      sessionId: 'session-two',
      title: 'Second session',
      messageCount: 6,
      lastTimestamp: new Date(fixtureTime - 60_000).toISOString(),
      provider: 'claude',
    },
  ],
};

const codexData = { ...historyData, sessions: historyData.sessions!.map(s => ({ ...s, provider: 'codex' })) };

function openActions(title: string) {
  const row = screen.getByText(title).closest('.history-item') as HTMLElement;
  fireEvent.click(within(row).getByRole('button', { name: 'history.moreActions' }));
}

function deleteDisabled(title: string) {
  openActions(title);
  const item = screen.getByRole('menuitem', { name: 'history.deleteSession' });
  const disabled = item.getAttribute('aria-disabled') === 'true';
  fireEvent.keyDown(item, { key: 'Escape' });
  return disabled;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('HistoryView native history', () => {
  const actions = { currentProvider: 'codex', onLoadSession: vi.fn(), onDeleteSession: vi.fn(),
    onDeleteSessions: vi.fn(), onExportSession: vi.fn(), onToggleFavorite: vi.fn(), onUpdateTitle: vi.fn(),
    onRegenerateTitle: vi.fn(), regeneratingTitleSessionIds: new Set<string>(), onConvertToCliSession: vi.fn() };

  it('fills a short list, pauses on failure, and does not auto-fill hidden results', () => {
    const load = vi.fn();
    window.loadCodexHistoryPage = load;
    const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(550);
    try {
      const page: HistoryData = { ...codexData, source: 'native', partial: true, cursor: 'next' };
      const view = (data: HistoryData) => <HistoryView {...actions} historyData={data} />;
      const { rerender } = render(view({ ...page, sessions: [], cursor: 'empty' }));
      expect(load).toHaveBeenCalledWith('empty');
      rerender(view(page));
      expect(load).toHaveBeenCalledWith('next');
      expect(screen.queryByText('history.loadMore')).toBeNull();
      rerender(view({ ...page, pageStatus: 'error' }));
      expect(load).toHaveBeenCalledTimes(2);
      fireEvent.click(screen.getByRole('button', { name: 'startupHistory.retry' }));
      expect(load).toHaveBeenCalledTimes(3);
      rerender(view({ ...page, pageStatus: 'loading' }));
      fireEvent.click(screen.getByRole('button', { name: 'history.favorites' }));
      rerender(view({ ...page, cursor: 'filtered' }));
      expect(load).toHaveBeenCalledTimes(3);
      fireEvent.click(screen.getByRole('button', { name: 'history.loadMore' }));
      expect(load).toHaveBeenLastCalledWith('filtered');
    } finally {
      height.mockRestore();
      delete window.loadCodexHistoryPage;
    }
  });

  it.each(['claude', 'codex'])('confirms the original cwd before opening cross-directory %s history', provider => {
    const onLoadSession = vi.fn();
    const data: HistoryData = { success: true, sessions: [{ sessionId: 'cross-directory', title: 'Sibling worktree',
      provider, cwd: '/sibling/repo', requiresCwdConfirmation: true }] };
    render(<HistoryView {...actions} currentProvider={provider} onLoadSession={onLoadSession} historyData={data} />);
    fireEvent.click(screen.getByText('Sibling worktree'));
    expect(onLoadSession).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('/sibling/repo')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'common.confirm' }));
    expect(onLoadSession).toHaveBeenCalledWith('cross-directory', provider, undefined, undefined);
  });

  it('cancelling a directory confirmation leaves the current session unchanged', () => {
    const onLoadSession = vi.fn();
    render(<HistoryView {...actions} onLoadSession={onLoadSession} historyData={{ success: true,
      sessions: [{ sessionId: 'cross', title: 'Cross directory', cwd: '/elsewhere', requiresCwdConfirmation: true }] }} />);
    fireEvent.click(screen.getByText('Cross directory'));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(onLoadSession).not.toHaveBeenCalled();
  });

  it('distinguishes unknown counts from zero and shows a message total only when known', () => {
    const data: HistoryData = { ...codexData, source: 'native', total: undefined,
      sessions: [{ ...codexData.sessions![0], messageCount: undefined }, { ...codexData.sessions![1], messageCount: 0 }] };
    const { rerender } = render(<HistoryView {...actions} historyData={data} />);
    expect(screen.getByText('Message count unavailable')).toBeTruthy();
    expect(screen.getByText('0 messages')).toBeTruthy();
    expect(screen.getByText('2 sessions')).toBeTruthy();
    expect(screen.queryByText('2 sessions · 2 messages')).toBeNull();
    rerender(<HistoryView {...actions} historyData={{ ...data, total: 7,
      sessions: [{ ...data.sessions![0], messageCount: 7 }, data.sessions![1]] }} />);
    expect(screen.getByText('7 messages')).toBeTruthy();
    expect(screen.getByText('2 sessions · 7 messages')).toBeTruthy();
    expect(screen.queryByText('Message count unavailable')).toBeNull();
  });

  it('does not turn overlapping metadata-only rows into a counted zero', () => {
    const session = { ...codexData.sessions![0], messageCount: undefined };
    render(<HistoryView {...actions} historyData={{ success: true, source: 'native', sessions: [session, { ...session }] }} />);
    expect(screen.getByText('Message count unavailable')).toBeTruthy();
    expect(screen.getByText('1 sessions')).toBeTruthy();
    expect(screen.queryByText('0 messages')).toBeNull();
  });

  it('does not borrow an older count when the latest native revision is unknown or empty', () => {
    const older = { ...codexData.sessions![0], lastTimestamp: '2026-10-01T00:00:00Z', nativeRevision: 'old', messageCount: 7 };
    const newer = { ...older, lastTimestamp: '2026-10-02T00:00:00Z', nativeRevision: 'new', messageCount: undefined };
    const { rerender } = render(<HistoryView {...actions} historyData={{ success: true, source: 'native', sessions: [older, newer] }} />);
    expect(screen.getByText('Message count unavailable')).toBeTruthy();
    expect(screen.queryByText('7 messages')).toBeNull();
    rerender(<HistoryView {...actions} historyData={{ success: true, source: 'native', sessions: [older, { ...newer, messageCount: 0 }] }} />);
    expect(screen.getByText('0 messages')).toBeTruthy();
    expect(screen.queryByText('7 messages')).toBeNull();
  });
});

describe('HistoryView running session protection', () => {
  const actions = { currentProvider: 'codex', currentSessionId: 'session-two', onLoadSession: vi.fn(),
    onDeleteSession: vi.fn(), onDeleteSessions: vi.fn(), onExportSession: vi.fn(), onToggleFavorite: vi.fn(),
    onUpdateTitle: vi.fn(), onConvertToCliSession: vi.fn(),
    onRegenerateTitle: vi.fn(), regeneratingTitleSessionIds: new Set<string>() };

  it('disables deletion and excludes both active and foreign owned sessions from selection', () => {
    const data = { ...codexData, sessions: codexData.sessions!.map(session => ({ ...session, running: true })) };
    render(<HistoryView {...actions} historyData={data} currentSessionBusy />);
    expect(deleteDisabled('First session')).toBe(true);
    expect(deleteDisabled('Second session')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByRole('checkbox', { name: 'Select First session' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByRole('checkbox', { name: 'Select Second session' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('0 selected')).toBeTruthy();
  });

  it('cancels an open confirmation when the current session starts a turn', () => {
    const { rerender } = render(<HistoryView {...actions} historyData={codexData} currentSessionBusy={false} />);
    openActions('Second session');
    fireEvent.click(screen.getByRole('menuitem', { name: 'history.deleteSession' }));
    expect(screen.getByRole('button', { name: 'Delete' })).toBeTruthy();
    rerender(<HistoryView {...actions} historyData={codexData} currentSessionBusy />);
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
    expect(actions.onDeleteSession).not.toHaveBeenCalled();
  });

  it('removes newly running rows from a pending batch before confirmation', () => {
    const { rerender } = render(<HistoryView {...actions} historyData={codexData} currentSessionBusy={false} />);
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }));
    rerender(<HistoryView {...actions} historyData={codexData} currentSessionBusy />);
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    expect(actions.onDeleteSessions).toHaveBeenCalledWith(['session-one']);
  });

  it('keeps host ownership protection when the local current session reports idle', () => {
    const data = { ...codexData, sessions: codexData.sessions!.map(session => ({
      ...session, running: true, ownedElsewhere: true })) };
    render(<HistoryView {...actions} historyData={data} currentSessionBusy={false} />);
    expect(deleteDisabled('Second session')).toBe(true);
    expect(deleteDisabled('First session')).toBe(true);
  });

  it('re-enables the current session once its turn ends, even if the list was captured mid-turn', () => {
    const data = { ...codexData, sessions: codexData.sessions!.map(session => ({ ...session, running: true })) };
    const { rerender } = render(<HistoryView {...actions} historyData={data} currentSessionBusy />);
    expect(deleteDisabled('Second session')).toBe(true);
    rerender(<HistoryView {...actions} historyData={data} currentSessionBusy={false} />);

    expect(deleteDisabled('Second session')).toBe(false);
    expect(deleteDisabled('First session')).toBe(true);
  });
});

describe('HistoryView multi-select', () => {
  it('deletes selected sessions after confirmation without loading them', () => {
    const onLoadSession = vi.fn();
    const onDeleteSession = vi.fn();
    const onDeleteSessions = vi.fn();

    render(
      <HistoryView
        historyData={historyData}
        currentProvider="claude"
        onLoadSession={onLoadSession}
        onDeleteSession={onDeleteSession}
        onDeleteSessions={onDeleteSessions}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={vi.fn()}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Select' }));

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select First session' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Second session' }));

    expect(screen.getByText('2 selected')).toBeTruthy();
    expect(onLoadSession).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }));

    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('Delete 2 selected sessions?')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    expect(onDeleteSession).not.toHaveBeenCalled();
    expect(onDeleteSessions).toHaveBeenCalledTimes(1);
    expect(onDeleteSessions).toHaveBeenCalledWith(['session-one', 'session-two']);
    expect(onLoadSession).not.toHaveBeenCalled();
  });
});

describe('HistoryView conversion', () => {
  it('confirms SDK session conversion without loading the row', () => {
    const onLoadSession = vi.fn();
    const onConvertToCliSession = vi.fn();

    render(
      <HistoryView
        historyData={{
          ...historyData,
          sessions: [
            {
              ...historyData.sessions![0],
              entrypoint: 'sdk-cli',
            },
          ],
        }}
        currentProvider="claude"
        onLoadSession={onLoadSession}
        onDeleteSession={vi.fn()}
        onDeleteSessions={vi.fn()}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={onConvertToCliSession}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    openActions('First session');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Convert to CLI session' }));

    const dialog = screen.getByRole('dialog', { name: 'Convert to CLI?' });
    expect(within(dialog).getByText('This changes the entrypoint.')).toBeTruthy();
    expect(onLoadSession).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Convert' }));

    expect(onConvertToCliSession).toHaveBeenCalledTimes(1);
    expect(onConvertToCliSession).toHaveBeenCalledWith('session-one');
    expect(onLoadSession).not.toHaveBeenCalled();
  });

  it('hides the convert button for the currently active session', () => {
    render(
      <HistoryView
        historyData={{
          ...historyData,
          sessions: [
            {
              ...historyData.sessions![0],
              entrypoint: 'sdk-cli',
            },
          ],
        }}
        currentProvider="claude"
        currentSessionId="session-one"
        onLoadSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onDeleteSessions={vi.fn()}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={vi.fn()}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    openActions('First session');
    expect(screen.queryByRole('menuitem', { name: 'Convert to CLI session' })).toBeNull();
  });

  it('does not offer conversion for unknown entrypoints the backend cannot rewrite', () => {
    render(
      <HistoryView
        historyData={{
          ...historyData,
          sessions: [
            {
              ...historyData.sessions![0],
              entrypoint: 'some-future-entrypoint',
            },
          ],
        }}
        currentProvider="claude"
        onLoadSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onDeleteSessions={vi.fn()}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={vi.fn()}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    openActions('First session');
    expect(screen.queryByRole('menuitem', { name: 'Convert to CLI session' })).toBeNull();
  });

  it('clears deep search state when existing history data refreshes', () => {
    const { rerender } = render(
      <HistoryView
        historyData={historyData}
        currentProvider="claude"
        onLoadSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onDeleteSessions={vi.fn()}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={vi.fn()}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    const deepSearchButton = screen.getByRole('button', { name: 'Deep Search' });
    fireEvent.click(deepSearchButton);

    expect(sendBridgeEvent).toHaveBeenCalledWith('deep_search_history', 'claude');
    expect(deepSearchButton).toHaveProperty('disabled', true);

    rerender(
      <HistoryView
        historyData={{
          ...historyData,
          total: 11,
        }}
        currentProvider="claude"
        onLoadSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onDeleteSessions={vi.fn()}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={vi.fn()}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    expect(screen.getByRole('button', { name: 'Deep Search' })).toHaveProperty('disabled', false);
  });
});

describe('HistoryView favorite visibility', () => {
  it('shows a persistent star and filters favorites within the current CLI', () => {
    render(
      <HistoryView
        historyData={{
          ...historyData,
          sessions: [
            {
              ...historyData.sessions![0],
              isFavorited: true,
              favoritedAt: Date.now(),
            },
            historyData.sessions![1],
          ],
        }}
        currentProvider="claude"
        onLoadSession={vi.fn()}
        onDeleteSession={vi.fn()}
        onDeleteSessions={vi.fn()}
        onExportSession={vi.fn()}
        onToggleFavorite={vi.fn()}
        onUpdateTitle={vi.fn()}
        onConvertToCliSession={vi.fn()}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    expect(screen.getByText('First session').closest('.history-item')?.querySelector('.history-star')).toBeTruthy();
    expect(screen.getByText('Second session').closest('.history-item')?.querySelector('.history-star')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'history.favorites' }));
    expect(screen.queryByText('Second session')).toBeNull();
    openActions('First session');
    expect(screen.getByRole('menuitem', { name: 'Unfavorite session' })).toBeTruthy();
  });
});

describe('HistoryView AI title regeneration', () => {
  const regenerateActions = {
    currentProvider: 'claude',
    onLoadSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onDeleteSessions: vi.fn(),
    onExportSession: vi.fn(),
    onToggleFavorite: vi.fn(),
    onUpdateTitle: vi.fn(),
    onConvertToCliSession: vi.fn(),
  };

  it.each(['claude', 'codex'])('offers regeneration only for Claude (%s)', provider => {
    render(<HistoryView {...regenerateActions} currentProvider={provider}
      historyData={provider === 'codex' ? codexData : historyData}
      onRegenerateTitle={vi.fn()} regeneratingTitleSessionIds={new Set()} />);
    openActions('First session');
    expect(!!screen.queryByRole('menuitem', { name: 'Regenerate title from conversation' })).toBe(provider === 'claude');
  });

  // A manual title (session-titles.json) wins over the AI title, so a
  // regeneration would report success while the title it produces can never
  // stick — the button is hidden for such sessions instead.
  it('hides the refresh button on sessions with a manual title', () => {
    render(
      <HistoryView
        {...regenerateActions}
        historyData={{
          ...historyData,
          sessions: [
            { ...historyData.sessions![0] },
            { ...historyData.sessions![0], sessionId: 'session-renamed', title: 'Manual', hasCustomTitle: true },
          ],
        }}
        onRegenerateTitle={vi.fn()}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    openActions('Manual');
    expect(screen.queryByRole('menuitem', { name: 'Regenerate title from conversation' })).toBeNull();
  });

  it('sends the bridge event on click and shows a disabled spinner while in flight', async () => {
    const onRegenerateTitle = vi.fn();
    const { rerender } = render(
      <HistoryView
        {...regenerateActions}
        historyData={historyData}
        onRegenerateTitle={onRegenerateTitle}
        regeneratingTitleSessionIds={new Set<string>()}
      />,
    );

    openActions('First session');
    const button = screen.getByRole('menuitem', { name: 'Regenerate title from conversation' });
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    expect(onRegenerateTitle).toHaveBeenCalledTimes(1);
    expect(onRegenerateTitle).toHaveBeenCalledWith('session-one');

    // Shared spinner state (SessionContext) drives the loading UI; the result
    // callback itself is covered by sessionTitles.test.ts.
    rerender(
      <HistoryView
        {...regenerateActions}
        historyData={historyData}
        onRegenerateTitle={onRegenerateTitle}
        regeneratingTitleSessionIds={new Set(['session-one'])}
      />,
    );
    expect(document.querySelector('.history-more .codicon-loading')).toBeTruthy();
    openActions('First session');
    const loadingButton = screen.getByRole('menuitem', { name: 'Regenerate title from conversation' });
    expect(loadingButton.getAttribute('aria-disabled')).toBe('true');
  });
});

describe('HistoryView CLI isolation and time groups', () => {
  const actions = {
    onLoadSession: vi.fn(), onDeleteSession: vi.fn(), onDeleteSessions: vi.fn(), onExportSession: vi.fn(),
    onToggleFavorite: vi.fn(), onUpdateTitle: vi.fn(), onRegenerateTitle: vi.fn(),
    regeneratingTitleSessionIds: new Set<string>(), onConvertToCliSession: vi.fn(),
  };
  const now = new Date();
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 23, 59);
  const mixed: HistoryData = {
    success: true,
    total: 110,
    sessions: [
      { sessionId: 'shared', title: 'Claude row', provider: 'claude', messageCount: 4,
        lastTimestamp: yesterday.toISOString(), entrypoint: 'sdk-cli' },
      { sessionId: 'shared', title: 'Codex row', provider: 'codex', messageCount: 99,
        lastTimestamp: now.toISOString(), isFavorited: true, entrypoint: 'app-server' },
      { sessionId: 'older', title: 'Claude today', provider: 'claude', messageCount: 6,
        lastTimestamp: now.toISOString(), entrypoint: 'cli' },
      { sessionId: 'other', title: 'Gemini row', provider: 'gemini', messageCount: 1, isFavorited: true },
    ],
  };

  it('scopes before deduplication, favorites, totals, ID search and loading', async () => {
    render(<HistoryView {...actions} currentProvider="claude" historyData={mixed} />);
    expect(screen.getByText('2 sessions · 10 messages')).toBeTruthy();
    expect(screen.queryByText('Codex row')).toBeNull();
    expect(screen.queryByText('Gemini row')).toBeNull();
    expect(screen.queryByRole('option', { name: /app-server/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'history.favorites' }));
    expect(screen.getByText('history.noSearchResults')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'history.all' }));
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'SHARED' } });
    expect(await screen.findByText('1 sessions · 4 messages')).toBeTruthy();
    fireEvent.click(screen.getByText('Claude row'));
    expect(actions.onLoadSession).toHaveBeenCalledWith('shared', 'claude', undefined, undefined);
  });

  it('excludes collapsed groups and foreign CLIs from batch deletion', () => {
    render(<HistoryView {...actions} currentProvider="claude" historyData={mixed} />);
    fireEvent.click(screen.getByRole('button', { name: /history.yesterday/ }));
    expect(screen.queryByText('Claude row')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Select' }));
    fireEvent.click(screen.getByRole('button', { name: 'Select all' }));
    expect(screen.getByText('1 selected')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Delete selected' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Delete' }));
    expect(actions.onDeleteSessions).toHaveBeenCalledWith(['older']);
  });

  it('drops an old CLI confirmation and cached results when switching with the same session ID', () => {
    const { rerender } = render(<HistoryView {...actions} currentProvider="claude" historyData={mixed} />);
    openActions('Claude row');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Convert to CLI session' }));
    expect(screen.getByRole('dialog')).toBeTruthy();
    rerender(<HistoryView {...actions} currentProvider="codex" historyData={{ ...mixed, provider: 'claude' }} />);
    expect(screen.getByText('history.loading')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    rerender(<HistoryView {...actions} currentProvider="codex" historyData={mixed} />);
    expect(screen.getByText('1 sessions · 99 messages')).toBeTruthy();
    expect(screen.queryByText('Claude row')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Deep Search' }));
    expect(sendBridgeEvent).toHaveBeenCalledWith('deep_search_history', 'codex');
    rerender(<HistoryView {...actions} currentProvider="gemini" historyData={{ ...mixed, source: 'native' }} />);
    expect(screen.getByText('history.loading')).toBeTruthy();
    rerender(<HistoryView {...actions} currentProvider="gemini" historyData={mixed} />);
    expect(screen.getByText('1 sessions · 1 messages')).toBeTruthy();
    expect(screen.getByText('Gemini row')).toBeTruthy();
  });
});
