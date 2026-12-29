import { fireEvent, render } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { beforeAll, describe, expect, it } from 'vitest';
import en from '../i18n/locales/en.json';
import { buildPermissionReceipt } from './permissionReceipt';
import { RequestJournalProvider, RequestRecords, type Receipt } from './RequestJournal';

const i18n = i18next.createInstance();
beforeAll(async () => {
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
});

function fileDecision(id: string): Receipt {
  const toolName = 'item/fileChange/requestApproval';
  const inputs = { proposedChanges: [{ path: 'src/one.ts' }, { path: 'src/two.ts' }] };
  return {
    id, kind: 'permission', toolName,
    ...buildPermissionReceipt({ toolName, codexMethod: toolName, inputs }, 'Allow Once', i18n.t.bind(i18n)),
  };
}

describe('permission receipt details', () => {
  it('shows each path just once on a standalone multi-file receipt', () => {
    const { container } = render(<I18nextProvider i18n={i18n}>
      <RequestRecords records={[fileDecision('a')]} pending={false} />
    </I18nextProvider>);
    expect(container.textContent?.match(/src\/one\.ts/g)).toHaveLength(1);
    expect(container.textContent?.match(/src\/two\.ts/g)).toHaveLength(1);
  });

  it('displays outcome counts without parsing translated labels', () => {
    const records: Receipt[] = [
      { ...fileDecision('a'), label: '拒绝', outcome: 'denied' },
      { ...fileDecision('b'), label: '已超时', outcome: 'timedOut' },
      { ...fileDecision('c'), label: '拒绝', outcome: 'denied' },
      { ...fileDecision('d'), label: '取消', outcome: 'cancelled' },
    ];
    const { container } = render(<I18nextProvider i18n={i18n}>
      <RequestRecords records={records} pending={false} />
    </I18nextProvider>);
    const title = container.querySelector('summary')?.textContent;
    expect(title).toContain('Deny ×2');
    expect(title).toContain('Timed out ×1');
    expect(title).toContain('Cancel ×1');
    expect(title).toContain('Edit files ×4');
  });

  it('restores group and file expansions after a slot moves, only in the same journal', () => {
    const records = ['a', 'b', 'c'].map(fileDecision);
    const view = (slot: string, provider = 'codex') => <I18nextProvider i18n={i18n}>
      <RequestJournalProvider provider={provider}>
        <RequestRecords key={slot} records={records} pending={false} />
      </RequestJournalProvider>
    </I18nextProvider>;
    const { container, rerender } = render(view('fallback'));
    const group = () => container.querySelector('details')!;
    const toggle = () => container.querySelector('button')!;
    group().open = true;
    fireEvent(group(), new Event('toggle'));
    fireEvent.click(toggle());
    rerender(view('tool'));
    expect(group().open).toBe(true);
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    rerender(view('other-session', 'claude'));
    expect(group().open).toBe(false);
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
  });
});
