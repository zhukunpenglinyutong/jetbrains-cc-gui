import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ProviderDialog from '../ProviderDialog';
import { BAILIAN, DEEPSEEK, catalogBase, repairMappings } from './modelCatalog';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(() => { vi.unstubAllGlobals(); });

const env = {
  ANTHROPIC_BASE_URL: DEEPSEEK,
  ANTHROPIC_AUTH_TOKEN: 'test-only',
  ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-v4.1-Flash[1m]',
  ANTHROPIC_DEFAULT_HAIKU_MODEL: 'deepseek-v4-flash',
  ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-v4-pro',
};
const json = JSON.stringify({ env });
const flash = 'deepseek-flash';
const pro = 'deepseek-v4-pro';

function setup(base = DEEPSEEK) {
  const onSave = vi.fn();
  const provider = {
    id: 'test', name: 'test', isActive: true,
    settingsConfig: { env: { ...env, ANTHROPIC_BASE_URL: base } },
  };
  render(<ProviderDialog isOpen provider={provider} onClose={vi.fn()} onSave={onSave} addToast={vi.fn()} />);
  return () => {
    fireEvent.click(screen.getByText('settings.provider.dialog.saveChanges'));
    return JSON.parse(onSave.mock.calls[0][0].jsonConfig).env;
  };
}

const refresh = () => fireEvent.click(screen.getByText('settings.provider.dialog.refreshModels'));
function bridge(complete = true, failed = false) {
  const send = vi.fn((message: string) => {
    const request = JSON.parse(message.slice(message.indexOf(':') + 1));
    const data = failed ? {} : { ids: [flash, pro], complete };
    window.dispatchEvent(new CustomEvent('claude-model-catalog', {
      detail: { requestId: request.requestId, ...data },
    }));
    return true;
  });
  vi.stubGlobal('sendToJava', send);
  return send;
}

it('rejects lookalike hosts and arbitrary paths', () => {
  expect(catalogBase('https://api.deepseek.com.example.org/anthropic')).toBeUndefined();
  expect(catalogBase(BAILIAN + '/other')).toBeUndefined();
});

it('leaves ambiguous replacements alone', () => {
  expect(repairMappings(json, [flash, 'deepseek-v5-flash'])).toBe(json);
});

it('does not promote Flash to Pro', () => {
  expect(repairMappings(json, [pro])).toBe(json);
});

it('repairs both stale tiers in a single draft and keeps context and other tiers', async () => {
  bridge();
  const save = setup();
  fireEvent.click(screen.getByRole('checkbox'));
  refresh();
  await screen.findByText('settings.provider.dialog.modelsRepaired');
  expect(save()).toEqual({ ...env, ANTHROPIC_DEFAULT_OPUS_MODEL: flash + '[1m]', ANTHROPIC_DEFAULT_HAIKU_MODEL: flash });
});

it('skips automatic repair on incomplete responses', async () => {
  bridge(false);
  const save = setup();
  fireEvent.click(screen.getByRole('checkbox'));
  refresh();
  await screen.findByRole('searchbox');
  expect(save()).toEqual(env);
});

it('fetches only on request and filters all four selectors while preserving manual entry', async () => {
  const fetcher = bridge();
  const save = setup(BAILIAN);
  expect(fetcher).not.toHaveBeenCalled();
  refresh();
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: 'PRO' } });
  const message = fetcher.mock.calls[0][0];
  expect(message.startsWith('get_claude_model_catalog:')).toBe(true);
  expect(JSON.parse(message.slice(message.indexOf(':') + 1))).toEqual({
    requestId: expect.any(String), base: BAILIAN, token: 'test-only',
  });
  expect(screen.getAllByRole('combobox')).toHaveLength(4);
  expect(screen.queryByRole('option', { name: flash })).toBeNull();
  fireEvent.change(screen.getByRole('combobox', { name: /opusModel/ }), { target: { value: pro } });
  expect(save().ANTHROPIC_DEFAULT_OPUS_MODEL).toBe(pro + '[1m]');
});

it('discards responses after a manual edit', async () => {
  const send = vi.fn();
  vi.stubGlobal('sendToJava', send);
  const save = setup();
  fireEvent.click(screen.getByRole('checkbox'));
  refresh();
  fireEvent.change(screen.getByDisplayValue(env.ANTHROPIC_DEFAULT_OPUS_MODEL), { target: { value: 'manual' } });
  const message = send.mock.calls[0][0];
  const { requestId } = JSON.parse(message.slice(message.indexOf(':') + 1));
  await act(async () => {
    window.dispatchEvent(new CustomEvent('claude-model-catalog', { detail: { requestId, ids: [flash], complete: true } }));
  });
  expect(save().ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('manual');
});

it('retains the draft on failed requests', async () => {
  bridge(false, true);
  const save = setup();
  refresh();
  await screen.findByText('settings.provider.dialog.catalogFailed');
  expect(save()).toEqual(env);
});

it('keeps DeepSeek repair off by default even on a complete catalog', async () => {
  bridge();
  const save = setup();
  refresh();
  await screen.findByRole('searchbox');
  expect(save()).toEqual(env);
});

it('keeps manual entry available when the bridge is unavailable', async () => {
  vi.stubGlobal('sendToJava', () => false);
  const save = setup();
  refresh();
  await screen.findByText('settings.provider.dialog.catalogFailed');
  fireEvent.change(screen.getByDisplayValue(env.ANTHROPIC_DEFAULT_HAIKU_MODEL), { target: { value: 'manual' } });
  expect(save().ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('manual');
});
