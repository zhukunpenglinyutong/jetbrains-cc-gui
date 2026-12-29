import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PromptEnhancerDialog } from './PromptEnhancerDialog';
import { usePromptEnhancer, type EnhancedPromptPayload } from './hooks/usePromptEnhancer';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { defaultValue?: string }) => {
      const map: Record<string, string> = {
        'promptEnhancer.title': 'Enhance Prompt',
        'promptEnhancer.originalPrompt': 'Original Prompt',
        'promptEnhancer.enhancedPrompt': 'Enhanced Prompt',
        'promptEnhancer.enhancing': 'Enhancing...',
        'promptEnhancer.partialResult': 'The enhanced prompt is incomplete.',
        'promptEnhancer.useEnhanced': 'Use Enhanced',
        'promptEnhancer.keepOriginal': 'Keep Original',
        'promptEnhancer.modeLabel': 'Mode',
        'promptEnhancer.modeAuto': 'Auto',
        'promptEnhancer.modeManual': 'Manual',
        'promptEnhancer.modeUnavailable': 'Unavailable',
        'promptEnhancer.providerLabel': 'CLI',
        'promptEnhancer.providerUnresolved': 'No CLI resolved',
        'promptEnhancer.modelLabel': 'Model',
        'promptEnhancer.modelUnresolved': 'Default model',
        'promptEnhancer.openSettings': 'Configure',
        'promptEnhancer.openSettingsTooltip': 'Open settings',
        'promptEnhancer.resolvingUsage': 'Resolving runtime config…',
        'providers.claude.label': 'Claude Code',
        'providers.codex.label': 'Codex',
      };
      return map[key] ?? options?.defaultValue ?? key;
    },
  }),
}));

vi.mock('../shared/ProviderModelIcon', () => ({
  ProviderModelIcon: ({ providerId }: { providerId: string }) => (
    <span data-testid={`provider-icon-${providerId}`}>{providerId}</span>
  ),
}));

function createEnterKeyRefs() {
  return {
    submittedOnEnterRef: { current: false },
    completionSelectedRef: { current: false },
    isComposingRef: { current: false },
    lastCompositionEndTimeRef: { current: 0 },
  };
}

function EnhancerWithEditor({ onInput }: { onInput: (text: string) => void }) {
  const editableRef = useRef<HTMLDivElement>(null);
  const enhancer = usePromptEnhancer({
    editableRef,
    getTextContent: () => editableRef.current?.innerText ?? '',
    setHasContent: () => {},
    onInput,
  });
  return (
    <>
      <div ref={editableRef} role="textbox" />
      <button type="button" onClick={enhancer.handleEnhancePrompt}>Start enhancement</button>
      <PromptEnhancerDialog
        editableRef={editableRef}
        enterKeyRefs={createEnterKeyRefs()}
        isOpen={enhancer.showEnhancerDialog}
        isLoading={enhancer.isEnhancing}
        originalPrompt={enhancer.originalPrompt}
        enhancedPrompt={enhancer.enhancedPrompt}
        feedback={enhancer.feedback}
        onUseEnhanced={enhancer.handleUseEnhancedPrompt}
        onKeepOriginal={enhancer.handleKeepOriginalPrompt}
        onClose={enhancer.handleCloseEnhancerDialog}
      />
    </>
  );
}

function notifyEnhancer(payload: EnhancedPromptPayload) {
  const request = vi.mocked(window.sendToJava!).mock.calls.at(-1)?.[0];
  const requestId: string = JSON.parse(request!.slice('enhance_prompt:'.length)).requestId;
  act(() => window.updateEnhancedPrompt?.(JSON.stringify({ ...payload, requestId })));
}

describe('PromptEnhancerDialog', () => {
  beforeEach(() => {
    window.sendToJava = vi.fn();
  });

  afterEach(() => {
    delete window.sendToJava;
  });
  it('keeps the original editor text while streaming and after cancellation', () => {
    const onInput = vi.fn();
    render(<EnhancerWithEditor onInput={onInput} />);
    const editor = screen.getByRole('textbox');
    editor.innerText = 'Original prompt';
    fireEvent.click(screen.getByRole('button', { name: 'Start enhancement' }));
    const useEnhanced = screen.getByRole<HTMLButtonElement>('button', { name: 'Use Enhanced' });

    notifyEnhancer({ success: true, done: false, enhancedPrompt: 'Streamed preview' });
    expect(screen.getByText('Streamed preview')).toBeTruthy();
    expect(useEnhanced.disabled).toBe(true);
    fireEvent.click(useEnhanced);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(onInput).not.toHaveBeenCalled();

    notifyEnhancer({ success: false, done: true, enhancedPrompt: '', error: 'PI request cancelled' });
    notifyEnhancer({ success: true, done: false, enhancedPrompt: 'Late preview' });
    expect(screen.getByRole('alert').textContent).toBe('PI request cancelled');
    expect(screen.queryByText('Late preview')).toBeNull();
    expect(useEnhanced.disabled).toBe(true);
    fireEvent.click(useEnhanced);
    fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.innerText).toBe('Original prompt');
    expect(onInput).not.toHaveBeenCalled();
  });

  it.each(['button', 'Enter'])('shows the partial result warning and inserts only the draft with %s', (action) => {
    const onInput = vi.fn();
    render(<EnhancerWithEditor onInput={onInput} />);
    const editor = screen.getByRole('textbox');
    editor.innerText = 'Original prompt';
    fireEvent.click(screen.getByRole('button', { name: 'Start enhancement' }));

    notifyEnhancer({
      success: true, done: true, enhancedPrompt: 'Partial draft', error: 'Maximum output length reached',
    });
    const footer = screen.getByRole('button', { name: 'Use Enhanced' }).closest('.prompt-enhancer-footer') as HTMLElement;
    expect(within(footer).getByRole('alert').textContent).toBe('The enhanced prompt is incomplete.');
    expect(screen.getByText('Maximum output length reached').closest('.prompt-enhancer-content')).toBeTruthy();
    const useEnhanced = screen.getByRole<HTMLButtonElement>('button', { name: 'Use Enhanced' });
    expect(useEnhanced.disabled).toBe(false);
    if (action === 'button') fireEvent.click(useEnhanced);
    else fireEvent.keyDown(editor, { key: 'Enter' });
    expect(editor.innerText).toBe('Partial draft');
    expect(onInput).toHaveBeenCalledExactlyOnceWith('Partial draft');
  });

  it('renders nothing when closed', () => {
    const { container } = render(
      <PromptEnhancerDialog
        enterKeyRefs={createEnterKeyRefs()}
        isOpen={false}
        isLoading={false}
        originalPrompt="hi"
        enhancedPrompt=""
        onUseEnhanced={vi.fn()}
        onKeepOriginal={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it('shows mode, CLI and model from usageInfo', () => {
    render(
      <PromptEnhancerDialog
        enterKeyRefs={createEnterKeyRefs()}
        isOpen
        isLoading
        originalPrompt="rewrite this"
        enhancedPrompt=""
        usageInfo={{
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          resolutionSource: 'auto',
        }}
        onUseEnhanced={vi.fn()}
        onKeepOriginal={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId('prompt-enhancer-mode').textContent).toContain('Auto');
    expect(screen.getByTestId('prompt-enhancer-provider').textContent).toContain('Claude Code');
    expect(screen.getByTestId('prompt-enhancer-model').textContent).toContain('claude-sonnet-4-6');
  });

  it('shows manual mode label when resolutionSource is manual', () => {
    render(
      <PromptEnhancerDialog
        enterKeyRefs={createEnterKeyRefs()}
        isOpen
        isLoading={false}
        originalPrompt="x"
        enhancedPrompt="y"
        usageInfo={{
          provider: 'codex',
          model: 'gpt-5.5',
          resolutionSource: 'manual',
        }}
        onUseEnhanced={vi.fn()}
        onKeepOriginal={vi.fn()}
        onClose={vi.fn()}
      />
    );

    expect(screen.getByTestId('prompt-enhancer-mode').textContent).toContain('Manual');
    expect(screen.getByTestId('prompt-enhancer-provider').textContent).toContain('Codex');
  });

  it('invokes onOpenSettings when configure is clicked', () => {
    const onOpenSettings = vi.fn();
    render(
      <PromptEnhancerDialog
        enterKeyRefs={createEnterKeyRefs()}
        isOpen
        isLoading={false}
        originalPrompt="x"
        enhancedPrompt="y"
        usageInfo={{
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          resolutionSource: 'auto',
        }}
        onUseEnhanced={vi.fn()}
        onKeepOriginal={vi.fn()}
        onClose={vi.fn()}
        onOpenSettings={onOpenSettings}
      />
    );

    fireEvent.click(screen.getByTestId('prompt-enhancer-open-settings'));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('hides configure button when onOpenSettings is omitted', () => {
    render(
      <PromptEnhancerDialog
        enterKeyRefs={createEnterKeyRefs()}
        isOpen
        isLoading={false}
        originalPrompt="x"
        enhancedPrompt="y"
        onUseEnhanced={vi.fn()}
        onKeepOriginal={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.queryByTestId('prompt-enhancer-open-settings')).toBeNull();
  });

  it('shows resolving placeholder when usageInfo is missing', () => {
    render(
      <PromptEnhancerDialog
        enterKeyRefs={createEnterKeyRefs()}
        isOpen
        isLoading
        originalPrompt="x"
        enhancedPrompt=""
        usageInfo={null}
        onUseEnhanced={vi.fn()}
        onKeepOriginal={vi.fn()}
        onClose={vi.fn()}
      />
    );
    expect(screen.getByTestId('prompt-enhancer-meta-loading')).toBeTruthy();
    expect(screen.queryByTestId('prompt-enhancer-mode')).toBeNull();
  });
});
