import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelConfigSelect, SUBMENU_HOVER_DELAY_MS, SUBMENU_TRIGGER_DELAY_MS } from './ModelConfigSelect';
import { ModelConfigTogglesContext } from '../../../contexts/ModelConfigTogglesContext';
import { STORAGE_KEYS } from '../../../types/provider';

vi.mock('antd/es/switch', () => ({
  default: ({
    checked,
    disabled,
    onClick,
  }: {
    checked?: boolean;
    disabled?: boolean;
    onClick?: (checked: boolean, e: { stopPropagation: () => void }) => void;
  }) => (
    <button
      type="button"
      aria-pressed={checked}
      disabled={disabled}
      data-testid="context-switch"
      onClick={() => onClick?.(!checked, { stopPropagation: vi.fn() })}
    />
  ),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string; model?: string }) =>
      options?.model ?? options?.defaultValue ?? key,
  }),
}));

const claudeModels = [
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', description: 'Default' },
  { id: 'claude-haiku-4-5', label: 'Haiku 4.5', description: 'Fast' },
];

const codexModels = [
  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol' },
  { id: 'gpt-5.5', label: 'GPT-5.5' },
];

describe('ModelConfigSelect', () => {
  beforeEach(() => localStorage.clear());
  it('offers catalog-supported Codex Ultra and selects the native effort', () => {
    const onReasoningChange = vi.fn();
    render(<ModelConfigSelect selectedModel="gpt-6-astra" onModelSelect={vi.fn()}
      models={[{ id: 'gpt-6-astra', label: 'Astra', supportedReasoningEfforts: ['high', 'ultra'] }]}
      currentProvider="codex" reasoningEffort="high" onReasoningChange={onReasoningChange} />);
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-effort'));
    expect(screen.queryByText('Max')).toBeNull();
    fireEvent.click(screen.getByText('Ultra'));
    expect(onReasoningChange).toHaveBeenCalledWith('ultra');
  });

  it('toggles native Claude Ultracode independently of effort', () => {
    const onReasoningChange = vi.fn();
    const onClaudeUltracodeChange = vi.fn();
    render(<ModelConfigSelect selectedModel="claude-opus-5" onModelSelect={vi.fn()}
      models={[{ id: 'claude-opus-5', label: 'Opus' }]} currentProvider="claude"
      reasoningEffort="low" onReasoningChange={onReasoningChange}
      claudeUltracode={false} onClaudeUltracodeChange={onClaudeUltracodeChange} />);
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-ultracode'));
    expect(onClaudeUltracodeChange).toHaveBeenCalledWith(true);
    expect(onReasoningChange).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('model-config-option-effort'));
    expect(screen.queryByText('Ultra')).toBeNull();
  });

  it.each(['claude-sonnet-5-5', 'custom-native-model'])('defers Ultracode availability to the CLI for %s without xhigh', modelId => {
    const onClaudeUltracodeChange = vi.fn();
    const onReasoningChange = vi.fn();
    render(<ModelConfigSelect selectedModel={modelId} onModelSelect={vi.fn()}
      models={[{ id: modelId, label: modelId, supportedReasoningEfforts: ['low', 'medium', 'high'] }]}
      currentProvider="claude" reasoningEffort="low" onReasoningChange={onReasoningChange}
      onClaudeUltracodeChange={onClaudeUltracodeChange} />);
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-ultracode'));
    expect(onClaudeUltracodeChange).toHaveBeenCalledWith(true);
    expect(onReasoningChange).not.toHaveBeenCalled();
  });

  it('preserves restored Ultra through an open pending picker and reconciles a settled unknown model', () => {
    const onReasoningChange = vi.fn();
    const props = { selectedModel: 'custom-model', onModelSelect: vi.fn(), models: [],
      currentProvider: 'codex', reasoningEffort: 'ultra' as const, onReasoningChange };
    const { rerender } = render(<ModelConfigSelect {...props} reasoningCapabilitiesUnconfirmed />);
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-effort'));
    expect(onReasoningChange).not.toHaveBeenCalled();
    rerender(<ModelConfigSelect {...props} reasoningCapabilitiesUnconfirmed={false} />);
    expect(onReasoningChange).toHaveBeenCalledWith('high');
    expect(screen.getByTestId('model-config-trigger').textContent).not.toContain('Ultra');
  });

  it('allows disabling Ultracode after switching models', () => {
    const onClaudeUltracodeChange = vi.fn();
    render(<ModelConfigSelect selectedModel="claude-haiku-4-5" onModelSelect={vi.fn()}
      currentProvider="claude" claudeUltracode onClaudeUltracodeChange={onClaudeUltracodeChange} />);
    expect(screen.getByTestId('model-config-trigger').textContent).toContain('Ultracode');
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.keyDown(screen.getByTestId('model-config-option-ultracode'), { key: ' ' });
    expect(onClaudeUltracodeChange).toHaveBeenCalledWith(false);
  });
  it('keeps the effort row visible for an aggregated model', () => {
    render(<ModelConfigSelect selectedModel="ccs-claude-provider-a--glm-pro" onModelSelect={vi.fn()}
      models={[{ id: 'ccs-claude-provider-a--glm-pro', label: 'GLM Pro（供应商 A）' }]}
      currentProvider="claude" reasoningEffort="high" onReasoningChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    expect(screen.getByTestId('model-config-option-effort').textContent).toContain('High');
    fireEvent.click(screen.getByTestId('model-config-option-effort'));
    expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
  });
  it('shows cc-switch names in the trigger and list and selects another provider route', () => {
    const onModelSelect = vi.fn();
    localStorage.setItem(STORAGE_KEYS.CLAUDE_MODEL_MAPPING, JSON.stringify({
      sonnet: 'ccs-claude-provider-b--glm-5.3[1M]', opus: 'ccs-claude-provider-b--glm-5.3[1M]',
    }));
    const models = [
      { id: 'ccs-claude-provider-a--grok-4.7', label: 'grok-4.7（供应商 A）', description: 'grok-4.7 · 1M' },
      { id: 'ccs-claude-provider-b--glm-5.3', label: 'glm-5.3（供应商 B）', description: 'glm-5.3 · 1M' },
      { id: 'ccs-claude-provider-b--glm-5.3-flash', label: 'glm-5.3-flash（供应商 B）', description: 'glm-5.3-flash · 1M' },
    ];
    const { unmount } = render(<ModelConfigSelect
      selectedModel="ccs-claude-provider-b--glm-5.3[1m]" onModelSelect={onModelSelect}
      models={models} currentProvider="claude" longContextEnabled
    />);
    expect(screen.getByTestId('model-config-trigger').textContent).toContain(models[1].label);
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    for (const model of models) {
      const row = screen.getByTestId(`model-option-${model.id}`);
      expect(row.textContent).toContain(model.label);
      expect(row.textContent).toContain(model.description);
    }
    expect(screen.queryByTestId('model-option-claude-sonnet-5-5')).toBeNull();
    fireEvent.click(screen.getByTestId('model-option-ccs-claude-provider-a--grok-4.7'));
    expect(onModelSelect).toHaveBeenCalledWith('ccs-claude-provider-a--grok-4.7');
    unmount();
    localStorage.clear();
  });
  it('collapses model and effort into one summary trigger', () => {
    render(
      <ModelConfigSelect
        selectedModel="claude-sonnet-5-5"
        onModelSelect={vi.fn()}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
        longContextEnabled
        onLongContextChange={vi.fn()}
      />,
    );

    const trigger = screen.getByTestId('model-config-trigger');
    expect(trigger.textContent).toContain('models.claude.sonnet55.label');
    expect(trigger.textContent).toContain('1M');
    expect(trigger.textContent).toContain('High');
    expect(screen.queryByTestId('model-config-dropdown')).toBeNull();
  });

  it('shows the model list flat with the function rows below it', () => {
    render(
      <ModelConfigSelect
        selectedModel="claude-sonnet-5-5"
        onModelSelect={vi.fn()}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
        longContextEnabled
        onLongContextChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('model-config-trigger'));

    // Model list is inline, not behind a fly-out row.
    expect(screen.getByTestId('model-selector-dropdown')).toBeTruthy();
    expect(screen.getByTestId('model-option-claude-sonnet-5-5')).toBeTruthy();
    // All function rows sit below the model list, next to the trigger.
    const modelList = screen.getByTestId('model-selector-dropdown');
    for (const rowTestId of ['model-config-option-context', 'model-config-option-effort']) {
      expect(
        modelList.compareDocumentPosition(screen.getByTestId(rowTestId))
          & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
    }
    // Effort is a row that opens a fly-out.
    expect(screen.getByTestId('model-config-option-effort')).toBeTruthy();
    expect(screen.getByTestId('model-config-option-effort').textContent).toContain('High');
    expect(screen.queryByTestId('reasoning-selector-dropdown')).toBeNull();
    expect(screen.getByTestId('model-config-option-context')).toBeTruthy();
    expect(screen.queryByTestId('model-config-option-speed')).toBeNull();
  });

  it('closes the popover after switching to a different model', () => {
    const onModelSelect = vi.fn();
    render(
      <ModelConfigSelect
        selectedModel="claude-sonnet-5-5"
        onModelSelect={onModelSelect}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-option-claude-haiku-4-5'));

    expect(onModelSelect).toHaveBeenCalledWith('claude-haiku-4-5');
    expect(screen.queryByTestId('model-config-dropdown')).toBeNull();
  });

  it('keeps the popover open when clicking the already-selected model', () => {
    const onModelSelect = vi.fn();
    render(
      <ModelConfigSelect
        selectedModel="claude-sonnet-5-5"
        onModelSelect={onModelSelect}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-option-claude-sonnet-5-5'));

    expect(screen.getByTestId('model-config-dropdown')).toBeTruthy();
  });

  it('opens the effort fly-out and selects a new level, closing the menu', () => {
    const onReasoningChange = vi.fn();
    render(
      <ModelConfigSelect
        selectedModel="claude-sonnet-5-5"
        onModelSelect={vi.fn()}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={onReasoningChange}
        longContextEnabled
        onLongContextChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-effort'));

    expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
    fireEvent.click(screen.getByText('Low'));

    expect(onReasoningChange).toHaveBeenCalledWith('low');
    expect(screen.queryByTestId('model-config-dropdown')).toBeNull();
  });

  it('hides the effort row for Claude models without adaptive thinking', () => {
    render(
      <ModelConfigSelect
        selectedModel="claude-haiku-4-5"
        onModelSelect={vi.fn()}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
        longContextEnabled
        onLongContextChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('model-config-trigger'));
    expect(screen.queryByTestId('model-config-option-effort')).toBeNull();
    expect(screen.getByTestId('model-selector-dropdown')).toBeTruthy();
  });

  it('shows Codex speed as a nested row instead of a toolbar dropdown', () => {
    const onCodexFastModeChange = vi.fn();
    render(
      <ModelConfigSelect
        selectedModel="gpt-5.6-sol"
        onModelSelect={vi.fn()}
        models={codexModels}
        currentProvider="codex"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
        codexFastMode="normal"
        onCodexFastModeChange={onCodexFastModeChange}
      />,
    );

    const trigger = screen.getByTestId('model-config-trigger');
    expect(trigger.textContent).toContain('GPT-5.6 Sol');
    expect(trigger.textContent).not.toContain('Standard');

    vi.useFakeTimers();
    try {
      fireEvent.click(trigger);
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-speed'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS);
      });
      fireEvent.click(screen.getByText('Fast'));

      expect(onCodexFastModeChange).toHaveBeenCalledWith('fast');
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles Claude 1M context from the trailing rows', () => {
    const onLongContextChange = vi.fn();
    render(
      <ModelConfigSelect
        selectedModel="claude-sonnet-5-5"
        onModelSelect={vi.fn()}
        models={claudeModels}
        currentProvider="claude"
        reasoningEffort="high"
        onReasoningChange={vi.fn()}
        longContextEnabled
        onLongContextChange={onLongContextChange}
      />,
    );

    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('context-switch'));

    expect(onLongContextChange).toHaveBeenCalledWith(false);
  });

  describe('submenu hover delay', () => {
    const dshModels = [
      { id: 'grok-4.6', label: 'Grok 4.6' },
      { id: 'deepseek-v4-flash', label: 'DeepSeek-V4-Flash' },
    ];

    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not steal the effort submenu while the pointer crosses the preset row', () => {
      render(
        <ModelConfigSelect
          selectedModel="grok-4.6"
          onModelSelect={vi.fn()}
          models={dshModels}
          currentProvider="dsh"
          reasoningEffort="high"
          onReasoningChange={vi.fn()}
          dshPreset=""
          onDshPresetChange={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId('model-config-trigger'));
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-effort'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS);
      });
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();

      fireEvent.mouseEnter(screen.getByTestId('model-config-option-preset'));
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
      expect(screen.queryByTestId('dsh-preset-dropdown')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(SUBMENU_HOVER_DELAY_MS - 1);
      });
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
      expect(screen.queryByTestId('dsh-preset-dropdown')).toBeNull();

      // Arriving in the fly-out (which stops mouseenter bubbling) still
      // cancels the pending preset switch.
      fireEvent.mouseOver(screen.getByTestId('reasoning-selector-dropdown'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_HOVER_DELAY_MS);
      });
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
      expect(screen.queryByTestId('dsh-preset-dropdown')).toBeNull();
    });

    it('dismisses the effort fly-out when the pointer moves onto the flat model list', () => {
      render(
        <ModelConfigSelect
          selectedModel="grok-4.6"
          onModelSelect={vi.fn()}
          models={dshModels}
          currentProvider="dsh"
          reasoningEffort="high"
          onReasoningChange={vi.fn()}
          dshPreset=""
          onDshPresetChange={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId('model-config-trigger'));
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-effort'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS);
      });
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();

      fireEvent.mouseEnter(screen.getByTestId('model-selector-dropdown'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_HOVER_DELAY_MS);
      });
      expect(screen.queryByTestId('reasoning-selector-dropdown')).toBeNull();
      // The main popover stays open; only the fly-out is dismissed.
      expect(screen.getByTestId('model-config-dropdown')).toBeTruthy();
    });

    it('opens the preset submenu after the pointer rests on it, or immediately on click', () => {
      render(
        <ModelConfigSelect
          selectedModel="grok-4.6"
          onModelSelect={vi.fn()}
          models={dshModels}
          currentProvider="dsh"
          reasoningEffort="high"
          onReasoningChange={vi.fn()}
          dshPreset=""
          onDshPresetChange={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId('model-config-trigger'));
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-effort'));
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-preset'));

      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS);
      });
      expect(screen.getByTestId('dsh-preset-dropdown')).toBeTruthy();
      expect(screen.queryByTestId('reasoning-selector-dropdown')).toBeNull();

      fireEvent.click(screen.getByTestId('model-config-option-effort'));
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
    });

    it('delays the first fly-out so a passing pointer does not trigger it', () => {
      render(
        <ModelConfigSelect
          selectedModel="grok-4.6"
          onModelSelect={vi.fn()}
          models={dshModels}
          currentProvider="dsh"
          reasoningEffort="high"
          onReasoningChange={vi.fn()}
          dshPreset=""
          onDshPresetChange={vi.fn()}
        />,
      );

      fireEvent.click(screen.getByTestId('model-config-trigger'));
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-effort'));

      // Passing by: no fly-out yet.
      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS - 1);
      });
      expect(screen.queryByTestId('reasoning-selector-dropdown')).toBeNull();

      // Leaving the row before the delay cancels the pending open.
      fireEvent.mouseEnter(screen.getByTestId('model-selector-dropdown'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS);
      });
      expect(screen.queryByTestId('reasoning-selector-dropdown')).toBeNull();

      // Resting on the row for the full delay opens the fly-out.
      fireEvent.mouseEnter(screen.getByTestId('model-config-option-effort'));
      act(() => {
        vi.advanceTimersByTime(SUBMENU_TRIGGER_DELAY_MS);
      });
      expect(screen.getByTestId('reasoning-selector-dropdown')).toBeTruthy();
    });
  });
});

describe('ModelConfigSelect — OMP approvals and effort', () => {
  const ompModels = [
    { id: 'auto', label: 'OMP Auto' },
    { id: 'anthropic/claude-opus-5-5', label: 'Opus', supportedReasoningEfforts: ['low', 'high', 'max'] },
  ];

  const renderOmp = (props: Partial<React.ComponentProps<typeof ModelConfigSelect>> = {}) => render(
    <ModelConfigSelect
      selectedModel="auto"
      onModelSelect={vi.fn()}
      models={ompModels}
      currentProvider="omp"
      reasoningEffort="high"
      onReasoningChange={vi.fn()}
      ompApprovalMode="default"
      onOmpApprovalModeChange={vi.fn()}
      {...props}
    />,
  );

  it('shows the approvals row for omp and reports the chosen option id', () => {
    const onOmpApprovalModeChange = vi.fn();
    renderOmp({ onOmpApprovalModeChange });
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-approval'));
    for (const id of ['default', 'always-ask', 'write', 'yolo']) {
      expect(screen.getByTestId(`omp-approval-option-${id}`)).toBeTruthy();
    }
    fireEvent.click(screen.getByTestId('omp-approval-option-write'));
    expect(onOmpApprovalModeChange).toHaveBeenCalledWith('write');
  });

  it.each(['claude', 'codex', 'dsh', 'pi'])('hides the approvals row for %s', (provider) => {
    renderOmp({ currentProvider: provider });
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    expect(screen.queryByTestId('model-config-option-approval')).toBeNull();
  });

  it('adds a non-default approval to the summary text only', () => {
    const { unmount } = renderOmp({ ompApprovalMode: 'yolo' });
    expect(screen.getByTestId('model-config-trigger').textContent).toContain('Full auto');
    unmount();
    renderOmp({ ompApprovalMode: 'default' });
    expect(screen.getByTestId('model-config-trigger').textContent).not.toContain('Default');
  });

  it('offers only the selected model\'s effort levels, including max', () => {
    renderOmp({ selectedModel: 'anthropic/claude-opus-5-5' });
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-effort'));
    const dropdown = screen.getByTestId('reasoning-selector-dropdown');
    expect(dropdown.querySelectorAll('.selector-option')).toHaveLength(3);
  });

  it('offers no max for auto, whose model the plugin does not know', () => {
    renderOmp({ selectedModel: 'auto' });
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-effort'));
    const dropdown = screen.getByTestId('reasoning-selector-dropdown');
    expect(dropdown.querySelectorAll('.selector-option')).toHaveLength(4);
    expect(dropdown.textContent).not.toContain('Max');
  });
});

describe('ModelConfigSelect Gemini sandbox toggle', () => {
  const geminiModels = [{ id: 'auto', label: 'Default (CLI)' }];

  it('renders and toggles Gemini sandbox via click and keyboard, and updates trigger summary', () => {
    const onGeminiSandboxChange = vi.fn();
    const { rerender } = render(
      <ModelConfigSelect
        selectedModel="auto"
        onModelSelect={vi.fn()}
        models={geminiModels}
        currentProvider="gemini"
        geminiSandbox={false}
        onGeminiSandboxChange={onGeminiSandboxChange}
      />
    );
    expect(screen.getByTestId('model-config-trigger').textContent).not.toContain('Sandbox');

    fireEvent.click(screen.getByTestId('model-config-trigger'));
    const row = screen.getByTestId('model-config-option-gemini-sandbox');
    expect(row.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(row);
    expect(onGeminiSandboxChange).toHaveBeenCalledWith(true);

    rerender(
      <ModelConfigSelect
        selectedModel="auto"
        onModelSelect={vi.fn()}
        models={geminiModels}
        currentProvider="gemini"
        geminiSandbox={true}
        onGeminiSandboxChange={onGeminiSandboxChange}
      />
    );
    expect(screen.getByTestId('model-config-trigger').textContent).toContain('Sandbox');
    fireEvent.keyDown(screen.getByTestId('model-config-option-gemini-sandbox'), { key: ' ' });
    expect(onGeminiSandboxChange).toHaveBeenLastCalledWith(false);
  });

  it('reads Gemini sandbox state and handler from ModelConfigTogglesContext when props are omitted', () => {
    const onGeminiSandboxChange = vi.fn();
    render(
      <ModelConfigTogglesContext.Provider value={{ geminiSandbox: true, onGeminiSandboxChange }}>
        <ModelConfigSelect
          selectedModel="auto"
          onModelSelect={vi.fn()}
          models={geminiModels}
          currentProvider="gemini"
        />
      </ModelConfigTogglesContext.Provider>
    );
    expect(screen.getByTestId('model-config-trigger').textContent).toContain('Sandbox');
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    fireEvent.click(screen.getByTestId('model-config-option-gemini-sandbox'));
    expect(onGeminiSandboxChange).toHaveBeenCalledWith(false);
  });

  it.each(['claude', 'codex', 'omp'])('hides the Gemini sandbox row for %s', (provider) => {
    render(
      <ModelConfigSelect
        selectedModel="auto"
        onModelSelect={vi.fn()}
        models={geminiModels}
        currentProvider={provider}
        geminiSandbox={true}
        onGeminiSandboxChange={vi.fn()}
      />
    );
    expect(screen.getByTestId('model-config-trigger').textContent).not.toContain('Sandbox');
    fireEvent.click(screen.getByTestId('model-config-trigger'));
    expect(screen.queryByTestId('model-config-option-gemini-sandbox')).toBeNull();
  });
});
