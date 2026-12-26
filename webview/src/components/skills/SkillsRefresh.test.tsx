import { act, fireEvent, render, screen, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, it, expect, vi } from 'vitest';
import { useCodexNativeCatalog } from '../../hooks/useCodexNativeCatalog';
import { dollarCommandProvider, rememberNativeCodexSkill, selectedCodexSkillInputs } from '../ChatInputBox/providers/dollarCommandProvider';
import { advanceTranscriptIdentity } from '../../utils/sessionTransitionState';
import { CodexSkillsProvider } from '../../contexts/CodexSkillsContext';
import { SkillsSettingsSection } from './SkillsSettingsSection';

vi.mock('../../i18n/config', () => ({ default: { t: (key: string) => key } }));

function Panel({ currentProvider }: { currentProvider: string }) {
  return (
    <CodexSkillsProvider provider={currentProvider} sessionId="current">
      <SkillsSettingsSection currentProvider={currentProvider} />
    </CodexSkillsProvider>
  );
}

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));
const calls: string[] = [];
let refusals = 0;
beforeEach(() => {
  vi.useFakeTimers();
  window.sendToJava = message => {
    calls.push(message);
    if (refusals > 0) {
      refusals--;
      return false;
    }
    return true;
  };
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  refusals = 0;
  calls.length = 0;
  delete window.sendToJava;
});
function lastRequest() {
  const line = calls.at(-1)!;
  return JSON.parse(line.slice(line.indexOf(':') + 1));
}
const deliver = (requestId: string, payload: object) =>
  act(() => {
    window.dispatchEvent(
      new CustomEvent('codex-native-data', {
        detail: { requestType: 'codex_native_list_skills', requestId, ...payload },
      }),
    );
  });
const claude = (requestId: string | undefined, payload: object = { global: {}, local: {} }) =>
  act(() => window.updateSkills!(JSON.stringify({ requestId, ...payload })));
const refreshButton = () => screen.getByTitle('chat.refresh') as HTMLButtonElement;
const refresh = () => fireEvent.click(refreshButton());
const successToasts = () => document.querySelectorAll('.toast-success .toast-message');
const enabled = { name: 'example', path: '/a/.agents/skills/example/SKILL.md', enabled: true, scope: 'repo' };
const bad = [{ message: 'bad frontmatter', path: '/a/bad/SKILL.md' }];

it('two refusals then success and no replay on provider switch', () => {
  refusals = 2;
  const view = render(<Panel currentProvider="codex" />);
  expect(refreshButton().disabled).toBe(false);
  refresh();
  expect(refreshButton().disabled).toBe(false);
  expect(document.querySelectorAll('.toast-error').length).toBe(2);
  refresh();
  expect(refreshButton().disabled).toBe(true);
  deliver(lastRequest().requestId, { data: [] });
  expect(refreshButton().disabled).toBe(false);
  expect(successToasts().length).toBe(1);
  refresh();
  deliver(lastRequest().requestId, { error: 'failure' });
  view.rerender(<Panel currentProvider="claude" />);
  claude(lastRequest().requestId);
  view.rerender(<Panel currentProvider="codex" />);
  expect(document.body.textContent).not.toContain('failure');
});

it.each(['claude', 'codex'])('%s timeout and retry, old numbered reply, accepted empty list', provider => {
  render(<Panel currentProvider={provider} />);
  const old = lastRequest().requestId;
  act(() => vi.advanceTimersByTime(provider === 'codex' ? 45000 : 15000));
  expect(refreshButton().disabled).toBe(false);
  expect(document.querySelectorAll('.toast-error').length).toBe(1);
  refresh();
  const newId = lastRequest().requestId;
  provider === 'codex' ? deliver(old, { data: [] }) : claude(old);
  expect(refreshButton().disabled).toBe(true);
  expect(successToasts().length).toBe(0);
  provider === 'codex' ? deliver(newId, { data: [] }) : claude(newId);
  expect(refreshButton().disabled).toBe(false);
  expect(successToasts().length).toBe(1);
});

it.each([
  ['codex', true],
  ['codex', false],
  ['claude', true],
  ['claude', false],
] as const)('%s manual then import, manual first = %s', (provider, first) => {
  render(<Panel currentProvider={provider} />);
  function reply(id: string) {
    provider === 'codex' ? deliver(id, { data: [] }) : claude(id);
  }
  reply(lastRequest().requestId);
  refresh();
  const manual = lastRequest().requestId;
  act(() => window.skillImportResult!(JSON.stringify({ success: true, count: 1 })));
  const automatic = lastRequest().requestId;
  expect(automatic).not.toBe(manual);
  reply(first ? manual : automatic);
  expect(refreshButton().disabled).toBe(first);
  reply(first ? automatic : manual);
  expect(refreshButton().disabled).toBe(false);
  expect(document.body.textContent).not.toContain('skills.refreshed');
});

it('Claude retains a valid list through failure then clears on recovery', () => {
  render(<Panel currentProvider="claude" />);
  claude(lastRequest().requestId, { global: {}, local: { example: { ...enabled, id: 'test', scope: 'local' } } });
  refresh();
  claude(lastRequest().requestId, { ok: false });
  expect(screen.queryByText('example')).toBeTruthy();
  expect(successToasts().length).toBe(0);
  refresh();
  claude(lastRequest().requestId);
  expect(screen.queryByText('example')).toBeNull();
  expect(successToasts().length).toBe(1);
});

it('one warning plus seven valid skills and a confirmed disable', () => {
  render(<Panel currentProvider="codex" />);
  const skills = Array.from({ length: 7 }, (_, i) => ({
    ...enabled,
    name: 'demo' + i,
    path: '/a/' + i + '/SKILL.md',
  }));
  deliver(lastRequest().requestId, { data: [{ cwd: '/a', skills, errors: bad }] });
  expect(screen.getAllByTitle('chat.clickToDisable')).toHaveLength(7);
  fireEvent.click(screen.getAllByTitle('chat.clickToDisable')[0]);
  act(() => window.skillToggleResult!(JSON.stringify({ ...lastRequest(), success: true, enabled: false })));
  deliver(lastRequest().requestId, {
    data: [{ cwd: '/a', skills: [{ ...skills[0], enabled: false }, ...skills.slice(1)], errors: bad }],
  });
  expect(screen.getAllByTitle('chat.clickToEnable')).toHaveLength(1);
  expect(screen.getAllByTitle('chat.clickToDisable')).toHaveLength(6);
});

it('honors a confirmed disable that arrives after leaving Settings even if the next read fails', async () => {
  const view = render(<PanelWithChat settings />);
  function PanelWithChat({ settings }: { settings: boolean }) {
    return (
      <CodexSkillsProvider provider="codex" sessionId="current">
        {settings && <SkillsSettingsSection currentProvider="codex" />}
      </CodexSkillsProvider>
    );
  }
  deliver(lastRequest().requestId, { data: [{ cwd: '/a', skills: [enabled] }] });
  fireEvent.click(screen.getByTitle('chat.clickToDisable'));
  const toggle = lastRequest();
  view.rerender(<PanelWithChat settings={false} />);
  act(() => window.skillToggleResult?.(JSON.stringify({ ...toggle, success: true, enabled: false })));
  expect(calls.at(-1)).toMatch(/^codex_native_list_skills:/);
  deliver(lastRequest().requestId, { error: 'unavailable' });
  expect(await dollarCommandProvider('', new AbortController().signal)).toEqual([]);
});

it('a retired workspace cannot disable a skill with the same path in the new workspace', async () => {
  render(<Panel currentProvider="codex" />);
  deliver(lastRequest().requestId, { cwd: '/a', data: [enabled] });
  fireEvent.click(screen.getByTitle('chat.clickToDisable'));
  const oldToggle = lastRequest();
  await act(async () => {
    window.dispatchEvent(new Event('codex-working-directory-changed'));
    await Promise.resolve();
  });
  deliver(lastRequest().requestId, { cwd: '/b', data: [enabled] });
  const previous = calls.length;
  act(() => window.skillToggleResult?.(JSON.stringify({ ...oldToggle, success: true, enabled: false })));
  expect(calls).toHaveLength(previous);
  expect((screen.getByTitle('chat.clickToDisable') as HTMLButtonElement).disabled).toBe(false);
  expect(await dollarCommandProvider('', new AbortController().signal)).toHaveLength(1);
});

it('a toggle result with the wrong path cannot consume a matching request ID', () => {
  render(<Panel currentProvider="codex" />);
  deliver(lastRequest().requestId, { cwd: '/a', data: [enabled] });
  fireEvent.click(screen.getByTitle('chat.clickToDisable'));
  const result = { ...lastRequest(), success: true, enabled: false };
  act(() => window.skillToggleResult?.(JSON.stringify({ ...result, skillPath: '/other/SKILL.md' })));
  expect((screen.getByTitle('chat.clickToDisable') as HTMLButtonElement).disabled).toBe(true);
  act(() => window.skillToggleResult?.(JSON.stringify(result)));
  expect(calls.at(-1)).toMatch(/^codex_native_list_skills:/);
});

it('a Claude toggle refreshes its own list and shows the success toast', () => {
  render(<Panel currentProvider="claude" />);
  claude(lastRequest().requestId, { global: {}, local: { example: { ...enabled, id: 'test', scope: 'local' } } });
  fireEvent.click(screen.getByTitle('chat.clickToDisable'));
  expect(calls.at(-1)).toMatch(/^toggle_skill:/);
  act(() => window.skillToggleResult?.(JSON.stringify({ ...lastRequest(), success: true, enabled: false })));
  expect(calls.at(-1)).toMatch(/^get_all_skills:/);
  expect(successToasts()).toHaveLength(1);
});

it('a new transcript retires the selected path even before either chat receives an SDK ID', async () => {
  render(<CodexSkillsProvider provider="codex" sessionId={null}>{null}</CodexSkillsProvider>);
  deliver(lastRequest().requestId, { cwd: '/a', data: [enabled] });
  const [choice] = await dollarCommandProvider('', new AbortController().signal);
  expect(rememberNativeCodexSkill(choice)).toBe(true);
  expect(selectedCodexSkillInputs('$example')).toHaveLength(1);
  const oldRequest = lastRequest().requestId;
  act(() => advanceTranscriptIdentity());
  expect(lastRequest().requestId).not.toBe(oldRequest);
  expect(selectedCodexSkillInputs('$example')).toEqual([]);
});

it('keeps the last confirmed deletion out of Settings and completion even if another file fails', async () => {
  render(<Panel currentProvider="codex" />);
  deliver(lastRequest().requestId, { data: [{ cwd: '/a', skills: [enabled] }] });
  fireEvent.click(screen.getByRole('button', { name: /example/, expanded: false }));
  fireEvent.click(screen.getByRole('button', { name: 'common.delete' }));
  fireEvent.click(document.querySelector('.btn-danger')!);
  expect(calls.at(-1)).toMatch(/^delete_skill:/);
  act(() => window.skillDeleteResult!(JSON.stringify({ success: true, skillPath: enabled.path })));
  deliver(lastRequest().requestId, { data: [{ cwd: '/a', skills: [], errors: bad }] });
  expect(screen.queryByText('example')).toBeNull();
  refresh();
  deliver(lastRequest().requestId, { error: 'unavailable' });
  expect(screen.queryByText('example')).toBeNull();
  expect(await dollarCommandProvider('', new AbortController().signal)).toEqual([]);
});

it('legacy unnumbered response cannot consume numbered manual retry', () => {
  render(<Panel currentProvider="claude" />);
  act(() => vi.advanceTimersByTime(15000));
  refresh();
  claude(undefined);
  expect(refreshButton().disabled).toBe(true);
});

it('complete, partial, then transport failure', () => {
  const { result } = renderHook(() => useCodexNativeCatalog('codex', '', true, 'skills'));
  deliver(lastRequest().requestId, { data: [{ skills: [enabled, { name: 'second', path: 'second' }] }] });
  act(() => {
    result.current.refresh();
  });
  deliver(lastRequest().requestId, { data: [{ skills: [enabled], errors: bad }] });
  act(() => {
    result.current.refresh();
  });
  deliver(lastRequest().requestId, { error: 'unavailable' });
  expect(result.current.skills.map(item => item.name)).toEqual(['example', 'second']);
});

it('initial Claude synchronous refusal is visible', () => {
  refusals = 1;
  render(<Panel currentProvider="claude" />);
  expect(refreshButton().disabled).toBe(false);
  expect(document.querySelectorAll('.toast-error').length).toBe(1);
});

it('Codex working directory auto-refresh cannot take a manual success', async () => {
  render(<Panel currentProvider="codex" />);
  deliver(lastRequest().requestId, { data: [] });
  refresh();
  const manual = lastRequest().requestId;
  await act(async () => {
    window.dispatchEvent(new Event('codex-working-directory-changed'));
    await Promise.resolve();
  });
  const automatic = lastRequest().requestId;
  expect(automatic).not.toBe(manual);
  deliver(automatic, { data: [] });
  deliver(manual, { data: [] });
  expect(successToasts()).toHaveLength(0);
});

it('missing data preserves good rows, true empty data clears them', () => {
  render(<Panel currentProvider="codex" />);
  deliver(lastRequest().requestId, { data: [{ skills: [enabled] }] });
  refresh();
  deliver(lastRequest().requestId, {});
  expect(screen.queryByText('example')).toBeTruthy();
  expect(successToasts()).toHaveLength(0);
  refresh();
  deliver(lastRequest().requestId, { data: [] });
  expect(screen.queryByText('example')).toBeNull();
  expect(successToasts()).toHaveLength(1);
});

it('keeps scope groups independent and finds disabled skills inside a collapsed group', () => {
  render(<Panel currentProvider="codex" />);
  const personal = { ...enabled, scope: 'user', path: '/b/example/SKILL.md', enabled: false };
  deliver(lastRequest().requestId, { data: [{ cwd: '/a', skills: [personal, enabled] }] });
  const groups = screen.getAllByRole('heading', { level: 4 });
  expect(groups.map(group => group.textContent)).toEqual(['skills.repo1', 'skills.user1']);
  fireEvent.click(screen.getByRole('button', { name: 'skills.user 1', expanded: true }));
  expect(screen.queryByTitle(personal.path)).toBeNull();
  expect(screen.getByTitle(enabled.path)).toBeTruthy();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '/b/example' } });
  expect(screen.getByTitle(personal.path)).toBeTruthy();
  expect(screen.queryByTitle(enabled.path)).toBeNull();
  fireEvent.click(screen.getByRole('combobox'));
  fireEvent.click(screen.getByRole('option', { name: /skills.disabled/ }));
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  expect(screen.getAllByRole('switch')).toHaveLength(1);
  fireEvent.click(screen.getByTitle(personal.path));
  expect(screen.getByText(personal.path)).toBeTruthy();
  fireEvent.click(screen.getByRole('switch'));
  expect(lastRequest()).toMatchObject({ skillPath: personal.path, enabled: false });
});
