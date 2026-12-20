import { act, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeEach } from 'vitest';
import { changelogPages as pages } from '../version/loadChangelog';
import { CHANGELOG_DATA } from '../version/changelog';
import { historyGroups } from '../../scripts/changelogPages';
import ChangelogDialog from './ChangelogDialog';

const REPO_URL = 'https://github.com/zhukunpenglinyutong/jetbrains-cc-gui';
const openBrowserMock = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh' },
  }),
}));

vi.mock('../utils/bridge', () => ({
  GITHUB_REPO_URL: 'https://github.com/zhukunpenglinyutong/jetbrains-cc-gui',
  openBrowser: (...args: unknown[]) => openBrowserMock(...args),
}));

const entries = [
  {
    version: '0.5.4',
    date: '2026-08-26',
    content: {
      en: '- New feature',
      zh: '- 新功能',
    },
  },
];

describe('ChangelogDialog star banner', () => {
  beforeEach(() => {
    window.localStorage.clear();
    openBrowserMock.mockClear();
  });

  it('shows the banner and opens the repo when the star button is clicked', () => {
    render(<ChangelogDialog isOpen onClose={() => {}} entries={entries} />);

    expect(screen.getByText('chat.openSourceBanner')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'chat.openSourceBannerStarAria' }));
    expect(openBrowserMock).toHaveBeenCalledWith(REPO_URL);
  });
});

describe('ChangelogDialog pagination', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('appends long notes near the bottom without replacing the visible text', () => {
    let intersect!: () => void;
    const disconnect = vi.fn();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = () => callback([{ isIntersecting: true }]);
      }
      observe = vi.fn();
      disconnect = disconnect;
    });
    const zh = Array.from({ length: 30 }, (_, i) => `- **Item ${i}**`).join('\n');
    const notes = [{ ...entries[0], content: { zh, en: '- Translation' } }];
    const { container } = render(<ChangelogDialog isOpen onClose={vi.fn()} entries={notes} />);
    const first = screen.getByText('Item 0');
    expect(screen.queryByText('Item 29')).toBeNull();
    expect(screen.queryByText('Translation')).toBeNull();
    for (let i = 0; i < 30 && !screen.queryByText('Translation'); i++) act(intersect);
    expect(screen.getByText('Item 0')).toBe(first);
    expect(screen.getByText('Translation')).toBeTruthy();
    expect(container.querySelectorAll('li')).toHaveLength(31);
    expect(container.querySelectorAll('.changelog-divider')).toHaveLength(1);
    expect(disconnect).toHaveBeenCalled();
  });

  it('lets the user retry a failed history read without closing the dialog', async () => {
    const load = vi.fn(async () => entries[0].content).mockRejectedValueOnce(new Error('read failed'));
    render(<ChangelogDialog isOpen onClose={vi.fn()} entries={[{ ...entries[0], content: load }]} />);
    fireEvent.click(await screen.findByText('chat.refresh'));
    expect(await screen.findByText('新功能')).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('bundles only the latest release eagerly and preserves every archived entry', async () => {
    const read = vi.fn(async (url: string) => {
      const group = historyGroups.find(({ name }) => url === '/assets/' + name);
      if (!group) throw new Error(`Unexpected URL ${url}`);
      return new Response(group.source);
    }).mockResolvedValueOnce(new Response('', { status: 503 }));
    vi.stubGlobal('fetch', read);
    expect(pages[0]).toEqual(CHANGELOG_DATA[0]);
    expect(pages).toHaveLength(CHANGELOG_DATA.length);
    for (const [index, page] of pages.entries()) {
      if (index === 0) continue;
      if (typeof page.content !== 'function') throw new Error(`Eager release ${page.version}`);
      if (index === 1) await expect(page.content()).rejects.toThrow('503');
      expect({ ...page, content: await page.content() }).toEqual(CHANGELOG_DATA[index]);
    }
    expect(read).toHaveBeenCalledTimes(historyGroups.length + 1);
  });

  it('loads on navigation, resets scroll, and ignores a late response after navigating back', async () => {
    let finish!: (content: { en: string; zh: string }) => void;
    const load = vi.fn(() => new Promise<{ en: string; zh: string }>(resolve => { finish = resolve; }));
    const history = [...entries, { version: '0.5.3', date: '', content: load }];
    const { container } = render(<ChangelogDialog isOpen onClose={vi.fn()} entries={history} />);
    expect(load).not.toHaveBeenCalled();
    const body = () => container.querySelector('.changelog-body')!;
    expect(body().textContent).toMatch(/新功能.*New feature/s);
    body().scrollTop = 100;
    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(load).toHaveBeenCalledOnce();
    expect(body().scrollTop).toBe(0);
    expect(body().textContent).toContain('common.loading');
    fireEvent.click(screen.getByRole('button', { name: 'Previous version' }));
    await act(async () => finish({ zh: '旧版本', en: '' }));
    expect(body().textContent).toContain('新功能');
    expect(body().textContent).not.toContain('旧版本');
  });

  it('reopens on the latest release without loading the previously viewed page again', async () => {
    const load = vi.fn(async () => ({ zh: '- **旧版本**', en: '' }));
    const history = [...entries, { version: '0.5.3', date: '', content: load }];
    const dialog = (isOpen: boolean) => <ChangelogDialog isOpen={isOpen} onClose={vi.fn()} entries={history} />;
    const { rerender } = render(dialog(true));
    fireEvent.click(screen.getByRole('button', { name: 'Next version' }));
    expect((await screen.findByText('旧版本')).tagName).toBe('STRONG');
    rerender(dialog(false));
    rerender(dialog(true));
    expect(screen.getByText('新功能')).toBeTruthy();
    expect(load).toHaveBeenCalledOnce();
  });
});
