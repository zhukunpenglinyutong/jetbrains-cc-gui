import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SessionSupplierContext } from '../../contexts/SessionSupplierContext';
import type { SessionSupplierState } from '../../hooks/useSessionSuppliers';
import { getCodexModelRestore, isCodexModelSwitchPending, setCodexModelSwitchPending } from '../../utils/codexModelSwitch';
import { STORAGE_KEYS } from '../../types/provider';
import { ButtonArea } from './ButtonArea';
import type { ModelInfo } from './types';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('./hooks/useToolbarSelectorCompact', () => ({ useToolbarSelectorCompact: () => false }));
vi.mock('./selectors', () => ({
  ConfigSelect: () => null, ModeSelect: () => null, ProviderSelect: () => null,
  ModelConfigSelect: ({ models, onModelSelect }: { models: ModelInfo[]; onModelSelect: (id: string) => void }) => (
    <div>
      {models.map(model => <button type="button" key={model.id} onClick={() => onModelSelect(model.id)}>{model.label}</button>)}
    </div>
  ),
}));
const catalog = vi.hoisted(() => ({ cliCatalogHasEntries: false }));
vi.mock('../../hooks/providers/useCliModels', () => ({
  useCliModels: () => ({ cliModels: [], ...catalog, refreshCliModels: vi.fn() }),
  useOmpRoles: () => [],
}));

describe('Codex model shortcuts with a supplier binding', () => {
  it('routes bound choices together, leaves unbound choices alone, and refuses an unavailable supplier', () => {
    localStorage.setItem(STORAGE_KEYS.CODEX_CUSTOM_MODELS, JSON.stringify([
      { id: 'flash', label: 'Bound model', supplierId: 'relay' },
      { id: 'unbound', label: 'Unbound model' },
      { id: 'missing', label: 'Unavailable model', supplierId: 'deleted' },
    ]));
    const session: SessionSupplierState = {
      provider: 'codex',
      supplierId: 'official',
      suppliers: [{ id: 'relay', name: 'Relay', available: true }],
      activeSupplierId: 'official',
      pending: false,
      busy: false,
      error: false,
      missing: false,
      deferred: false,
      refresh: vi.fn(),
      selectSupplier: vi.fn().mockResolvedValue(true),
      thinkingSettings: null,
    };
    const onModelSelect = vi.fn();
    const addToast = vi.fn();
    try {
      render(
        <SessionSupplierContext.Provider value={session}>
          <ButtonArea currentProvider="codex" selectedModel="flash" onModelSelect={onModelSelect} addToast={addToast} />
        </SessionSupplierContext.Provider>,
      );

      fireEvent.click(screen.getByRole('button', { name: 'Bound model' }));
      expect(session.selectSupplier).toHaveBeenCalledExactlyOnceWith('relay', 'flash');
      expect(onModelSelect).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'Unavailable model' }));
      expect(session.selectSupplier).toHaveBeenCalledTimes(1);
      expect(onModelSelect).not.toHaveBeenCalled();
      expect(addToast).toHaveBeenCalledWith('settings.pluginModels.supplierUnavailable', 'warning');

      fireEvent.click(screen.getByRole('button', { name: 'Unbound model' }));
      expect(onModelSelect).toHaveBeenCalledExactlyOnceWith('unbound');
    } finally {
      localStorage.removeItem(STORAGE_KEYS.CODEX_CUSTOM_MODELS);
    }
  });
});

it('blocks a vanished model while its bound fallback is unavailable', () => {
  catalog.cliCatalogHasEntries = true;
  localStorage.setItem(STORAGE_KEYS.CODEX_CUSTOM_MODELS, JSON.stringify([
    { id: 'flash', label: 'Flash', supplierId: 'b' },
  ]));
  const session: SessionSupplierState = {
    provider: 'codex', supplierId: 'a', suppliers: [{ id: 'b', name: 'B', available: false }],
    pending: false, busy: false, error: false, missing: false, deferred: false,
    refresh: vi.fn(), selectSupplier: vi.fn(), thinkingSettings: null,
  };
  const onModelSelect = vi.fn();
  try {
    render(
      <SessionSupplierContext.Provider value={session}>
        <ButtonArea currentProvider="codex" selectedModel="gone" onModelSelect={onModelSelect} />
      </SessionSupplierContext.Provider>,
    );
    expect(isCodexModelSwitchPending()).toBe(true);
    expect(getCodexModelRestore()).toMatchObject({ modelId: 'flash', supplierId: 'b' });
    expect(onModelSelect).not.toHaveBeenCalled();
    expect(session.selectSupplier).not.toHaveBeenCalled();
  } finally {
    setCodexModelSwitchPending(false);
    catalog.cliCatalogHasEntries = false;
    localStorage.removeItem(STORAGE_KEYS.CODEX_CUSTOM_MODELS);
  }
});
