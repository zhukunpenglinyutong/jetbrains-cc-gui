import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { UIStateProvider, useUIState } from '../../../contexts/UIStateContext';
import CommunitySection from './index';

const openBrowser = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

vi.mock('../../../utils/bridge', () => ({
  openBrowser: (url: string) => openBrowser(url),
}));

describe('CommunitySection chips', () => {
  beforeEach(() => openBrowser.mockReset());

  it('shows an instant label on hover instead of a delayed native title', async () => {
    render(<CommunitySection addToast={vi.fn()} />, { wrapper: UIStateProvider });
    const docs = screen.getByRole('link', { name: 'settings.socialDocs' });
    expect(docs.hasAttribute('title')).toBe(false);

    fireEvent.mouseEnter(docs);

    // The Douyin QR popover is always in the DOM with role="tooltip", so look for ours among them.
    await waitFor(() => {
      const labels = screen.getAllByRole('tooltip').map((el) => el.textContent);
      expect(labels).toContain('settings.socialDocs');
    });
  });

  it('opens every link chip in the system browser', () => {
    render(<CommunitySection addToast={vi.fn()} />, { wrapper: UIStateProvider });
    const expected: Record<string, string> = {
      'settings.socialGithub': 'https://github.com/zhukunpenglinyutong/idea-claude-code-gui',
      'settings.socialX': 'https://x.com/ZPeng31310',
      'settings.socialZhihu': 'https://www.zhihu.com/people/vscodeai',
      'settings.socialXiaohongshu': 'https://www.xiaohongshu.com/user/profile/64bd7444000000001403e31e',
      'settings.socialYoutube': 'https://www.youtube.com/@%E6%98%86%E9%B9%8F%E9%A9%AC%E4%B8%8A%E4%BC%98%E5%8C%96',
      'settings.socialDocs': 'https://docs.mossx.ai/jetbrains',
    };

    for (const [label, url] of Object.entries(expected)) {
      fireEvent.click(screen.getByRole('link', { name: label }));
      expect(openBrowser).toHaveBeenLastCalledWith(url);
    }
  });

  it('opens and closes version history without rerendering other UI state consumers', () => {
    const rendered = vi.fn();
    function OtherConsumer() {
      useUIState();
      rendered();
      return null;
    }
    render(<><OtherConsumer /><CommunitySection addToast={vi.fn()} /></>, { wrapper: UIStateProvider });
    fireEvent.click(screen.getByRole('button', { name: 'settings.versionHistory' }));
    expect(screen.getByText('changelog.title')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByText('changelog.title')).toBeNull();
    expect(rendered).toHaveBeenCalledOnce();
  });
});
