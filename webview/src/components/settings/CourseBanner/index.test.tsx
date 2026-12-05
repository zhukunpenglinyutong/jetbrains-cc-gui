import { fireEvent, render, screen } from '@testing-library/react';
import CourseBanner from './index';
import { COURSE_BANNER_DISMISSED_KEY } from '../../../utils/courseBannerPreference';

const i18nState = { language: 'zh' };
const openBrowser = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: i18nState }),
}));

vi.mock('../../../utils/bridge', () => ({
  openBrowser: (url: string) => openBrowser(url),
}));

describe('CourseBanner', () => {
  beforeEach(() => {
    localStorage.clear();
    openBrowser.mockReset();
    i18nState.language = 'zh';
  });

  it('only shows for Chinese UIs, because the course is in Chinese', () => {
    i18nState.language = 'en';
    const { container } = render(<CourseBanner source="providers" dismissible />);
    expect(container.innerHTML).toBe('');

    i18nState.language = 'zh-TW';
    render(<CourseBanner source="providers" dismissible />);
    expect(screen.getByText('settings.courseBanner.title')).toBeTruthy();
  });

  it('opens the course site tagged with the placement it was clicked from', () => {
    render(<CourseBanner source="community" />);
    fireEvent.click(screen.getByRole('button', { name: /settings\.courseBanner\.cta/ }));
    expect(openBrowser).toHaveBeenCalledWith('https://nengyongai.cn/?from=ccgui-community');
  });

  it('asks before hiding, and stays visible when the user cancels', () => {
    render(<CourseBanner source="providers" dismissible />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.courseBanner.dismiss' }));

    expect(screen.getByText('settings.courseBanner.confirmHint')).toBeTruthy();
    fireEvent.click(screen.getByText('common.cancel'));

    expect(screen.getByText('settings.courseBanner.title')).toBeTruthy();
    expect(localStorage.getItem(COURSE_BANNER_DISMISSED_KEY)).toBeNull();
  });

  it('hides for good once confirmed, but the community banner stays', () => {
    render(<CourseBanner source="providers" dismissible />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.courseBanner.dismiss' }));
    fireEvent.click(screen.getByText('settings.courseBanner.confirmOk'));

    expect(screen.queryByText('settings.courseBanner.title')).toBeNull();
    expect(localStorage.getItem(COURSE_BANNER_DISMISSED_KEY)).toBe('true');

    render(<CourseBanner source="community" />);
    expect(screen.getByText('settings.courseBanner.title')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.courseBanner.dismiss' })).toBeNull();
  });
});
