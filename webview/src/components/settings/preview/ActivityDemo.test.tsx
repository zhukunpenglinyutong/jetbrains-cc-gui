import { render, screen } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { expect, it } from 'vitest';
import en from '../../../i18n/locales/en.json';
import { ActivityDemo } from './ActivityDemo';

it('keeps the code selected while previewing the toolbar on and off', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const preview = (on: boolean) => <I18nextProvider i18n={i18n}>
    <ActivityDemo id="selectionToolbar" on={on} />
  </I18nextProvider>;
  const { rerender } = render(preview(true));
  expect(screen.getByText('session.user')).toBeTruthy();
  expect(screen.getByText('Send to CC GUI')).toBeTruthy();
  expect(screen.getByText('Ask CC GUI')).toBeTruthy();

  rerender(preview(false));
  expect(screen.getByText('session.user')).toBeTruthy();
  expect(screen.queryByText('Send to CC GUI')).toBeNull();
  expect(screen.queryByText('Ask CC GUI')).toBeNull();
});
