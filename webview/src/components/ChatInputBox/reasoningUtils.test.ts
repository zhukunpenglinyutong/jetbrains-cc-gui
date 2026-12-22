import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setSessionClaudeModelMappingPending, writeClaudeModelMapping } from '../../utils/claudeModelMapping';
import {
  claudeModelAllowsEffort,
  getAvailableReasoningLevels,
  isReasoningVisible,
  resolveCurrentReasoningLevel,
  resolveOmpReasoningLevel,
  useReasoningEffortGuard,
} from './reasoningUtils';
import { REASONING_LEVELS, type ReasoningEffort } from './types';

describe('cc-switch aggregated model effort', () => {
  beforeEach(() => {
    localStorage.clear();
    setSessionClaudeModelMappingPending(false);
  });
  it('uses the native Codex catalog for Ultra instead of the model family', () => {
    expect(getAvailableReasoningLevels('codex', 'gpt-6-astra', undefined, ['high', 'ultra']).map(level => level.id))
      .toEqual(['high', 'ultra']);
    expect(getAvailableReasoningLevels('codex', 'gpt-6-luna', undefined, ['low', 'high', 'max']).map(level => level.id))
      .toEqual(['low', 'high', 'max']);
    expect(getAvailableReasoningLevels('codex', 'gpt-6-astra').some(level => level.id === 'ultra')).toBe(false);
  });

  it.each(['claude', 'grok', 'dsh', 'kimi'])('never offers Codex Ultra to %s', provider => {
    expect(getAvailableReasoningLevels(provider, 'ccs-claude-route--anything', undefined, ['ultra']).some(level => level.id === 'ultra'))
      .toBe(false);
  });

  it('preserves restored Ultra until the catalog arrives, then corrects unsupported models', () => {
    const onChange = vi.fn();
    const { result, rerender } = renderHook(({ efforts, pending }: { efforts?: string[]; pending: boolean }) =>
      useReasoningEffortGuard('ultra', onChange, 'gpt-6-luna', 'codex', undefined, efforts, pending),
    { initialProps: { pending: true } as { efforts?: string[]; pending: boolean } });
    expect(result.current.currentLevel?.id).toBe('ultra');
    expect(onChange).not.toHaveBeenCalled();
    rerender({ efforts: ['medium', 'high', 'max'], pending: false });
    expect(onChange).toHaveBeenCalledWith('high');
  });

  it('reconciles restored Ultra when the settled catalog has no custom model capabilities', () => {
    const onChange = vi.fn();
    const { result, rerender } = renderHook(({ pending }) =>
      useReasoningEffortGuard('ultra', onChange, 'custom-model', 'codex', undefined, undefined, pending),
    { initialProps: { pending: true } });
    expect(result.current.currentLevel?.id).toBe('ultra');
    expect(onChange).not.toHaveBeenCalled();
    rerender({ pending: false });
    expect(result.current.currentLevel?.id).toBe('high');
    expect(onChange).toHaveBeenCalledWith('high');
  });

  it('keeps restored Ultra when the pending lookup confirms support', () => {
    const onChange = vi.fn();
    const { result, rerender } = renderHook(({ efforts, pending }: { efforts?: string[]; pending: boolean }) =>
      useReasoningEffortGuard('ultra', onChange, 'native-model', 'codex', undefined, efforts, pending),
    { initialProps: { pending: true } as { efforts?: string[]; pending: boolean } });
    rerender({ efforts: ['high', 'ultra'], pending: false });
    expect(result.current.currentLevel?.id).toBe('ultra');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('corrects Ultra when switching to another provider', () => {
    const onChange = vi.fn();
    renderHook(() => useReasoningEffortGuard('ultra', onChange, 'claude-opus-5', 'claude'));
    expect(onChange).toHaveBeenCalledWith('high');
  });

  it.each(['opus-5-5', 'opus-5-6', 'sonnet-5-5', 'sonnet-5-6'])('keeps all five efforts on %s', (model) => {
    const id = `claude-${model}[1m]`;
    expect(isReasoningVisible('claude', id)).toBe(true);
    const levels = getAvailableReasoningLevels('claude', id);
    expect(levels.map(level => level.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolveCurrentReasoningLevel('xhigh', levels)?.id).toBe('xhigh');
  });

  it('preserves all five effort levels for gateway models', () => {
    const id = 'ccs-claude-provider-a--glm-pro[1M]';
    expect(isReasoningVisible('claude', id)).toBe(true);
    expect(claudeModelAllowsEffort(id)).toBe(true);
    expect(getAvailableReasoningLevels('claude', id).map(level => level.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolveCurrentReasoningLevel('max', getAvailableReasoningLevels('claude', id))?.id).toBe('max');
  });

  it('checks the upstream model rather than the provider key or context suffix', () => {
    expect(getAvailableReasoningLevels('claude', 'ccs-claude-provider-a--claude-opus-5[1M]').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(getAvailableReasoningLevels('claude', 'ccs-claude-opus--glm-pro').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(isReasoningVisible('claude', 'claude-sonnet-5[1M]')).toBe(true);
  });

  it('keeps unsupported Claude models and malformed gateway routes excluded', () => {
    for (const id of ['claude-haiku-4-5', 'ccs-claude-provider-a--', 'ccs-claude---glm-pro']) {
      expect(isReasoningVisible('claude', id)).toBe(false);
      expect(claudeModelAllowsEffort(id)).toBe(false);
    }
  });

  it.each(['glm-pro', 'claude-sonnet-5'])('preserves xhigh and max for direct/route mapping %s', (model) => {
    writeClaudeModelMapping({ sonnet: model, sonnetName: 'Provider model' });
    expect(getAvailableReasoningLevels('claude', 'claude-sonnet-5').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(resolveCurrentReasoningLevel('xhigh', getAvailableReasoningLevels('claude', 'claude-sonnet-5'))?.id).toBe('xhigh');
  });

  it('refreshes effort levels when the mapping changes but the selected alias stays the same', () => {
    const onChange = vi.fn();
    const { result, rerender } = renderHook(() => useReasoningEffortGuard('xhigh', onChange, 'claude-sonnet-5', 'claude'));
    expect(onChange).toHaveBeenCalledWith('high');
    onChange.mockClear();
    writeClaudeModelMapping({ sonnet: 'claude-sonnet-5', sonnetName: 'Provider model' });
    rerender();
    expect(result.current.availableLevels.map(level => level.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('gateway model capabilities from CLAUDE_CODE_MODEL_CAPABILITIES', () => {
  beforeEach(() => {
    localStorage.clear();
    setSessionClaudeModelMappingPending(false);
  });
  const capabilities = 'auto/glm-5.3-flash=effort,xhigh_effort,max_effort;auto/basic=effort;team/*=effort,xhigh_effort;star-ai/qwen=effort,low_effort,medium_effort';

  it('shows declared gateway models and filters their effort levels', () => {
    writeClaudeModelMapping({ modelCapabilities: capabilities });
    expect(isReasoningVisible('claude', 'auto/glm-5.3-flash')).toBe(true);
    expect(claudeModelAllowsEffort('auto/glm-5.3-flash')).toBe(true);
    expect(getAvailableReasoningLevels('claude', 'auto/glm-5.3-flash').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(getAvailableReasoningLevels('claude', 'auto/glm-5.3-flash[1M]').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
    expect(getAvailableReasoningLevels('claude', 'auto/basic').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
    expect(getAvailableReasoningLevels('claude', 'team/sub-model').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(getAvailableReasoningLevels('claude', 'star-ai/qwen').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
  });

  it('keeps unlisted models hidden and built-ins unchanged', () => {
    writeClaudeModelMapping({ modelCapabilities: capabilities });
    expect(isReasoningVisible('claude', 'auto/unknown')).toBe(false);
    expect(claudeModelAllowsEffort('auto/unknown')).toBe(false);
    expect(isReasoningVisible('claude', 'claude-sonnet-5')).toBe(true);
  });

  it('applies overlapping rules in declaration order and honors explicit disables', () => {
    writeClaudeModelMapping({ modelCapabilities: '*=effort;auto/glm=-effort;auto/keep=effort,max_effort;auto/keep=-max_effort;auto/extend=xhigh_effort' });
    expect(isReasoningVisible('claude', 'auto/glm')).toBe(false);
    expect(getAvailableReasoningLevels('claude', 'auto/keep').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
    expect(getAvailableReasoningLevels('claude', 'auto/extend').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(getAvailableReasoningLevels('claude', 'claude-haiku-4-5').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
  });

  it('uses the routed model for aliases and direct selection', () => {
    writeClaudeModelMapping({ sonnet: 'auto/glm', modelCapabilities: 'auto/glm=effort' });
    expect(getAvailableReasoningLevels('claude', 'claude-sonnet-5').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
    expect(getAvailableReasoningLevels('claude', 'claude-sonnet-5[1M]').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
    expect(getAvailableReasoningLevels('claude', 'auto/glm').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
  });

  it('falls back to ANTHROPIC_MODEL when the family mapping is blank', () => {
    writeClaudeModelMapping({ main: 'auto/glm', modelCapabilities: 'auto/glm=effort,max_effort' });
    expect(getAvailableReasoningLevels('claude', 'claude-sonnet-5[1M]').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'max']);
  });

  it('applies rules only to the destination selected by Node, including provider-prefixed ids', () => {
    writeClaudeModelMapping({
      sonnet: 'auto/glm[1m]', main: 'auto/other',
      modelCapabilities: 'auto/glm=effort,-max_effort;auto/other=effort,max_effort;claude-sonnet-5=-effort;vendor/*=max_effort',
    });
    for (const model of ['auto/glm', 'claude-sonnet-5[1M]', 'vendor/claude-sonnet-5-5', 'sonnet']) {
      expect(claudeModelAllowsEffort(model)).toBe(true);
      expect(getAvailableReasoningLevels('claude', model).map(level => level.id)).toEqual(['low', 'medium', 'high']);
    }
    expect(claudeModelAllowsEffort('auto/unlisted')).toBe(false);
  });

  it('only removes levels from the original model capabilities for negative declarations', () => {
    writeClaudeModelMapping({ modelCapabilities: '*=-max_effort' });
    for (const id of ['claude-haiku-4-5', 'auto/unknown']) {
      expect(isReasoningVisible('claude', id)).toBe(false);
      expect(getAvailableReasoningLevels('claude', id)).toEqual([]);
    }
    expect(getAvailableReasoningLevels('claude', 'ccs-claude-a--glm').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
    writeClaudeModelMapping({ sonnet: 'claude-haiku-4-5', modelCapabilities: '*=-max_effort' });
    expect(claudeModelAllowsEffort('claude-sonnet-5')).toBe(false);
  });

  it('does not apply ANTHROPIC_MODEL capabilities to cc-switch routes', () => {
    writeClaudeModelMapping({ main: 'auto/glm', modelCapabilities: 'auto/glm=-effort' });
    expect(claudeModelAllowsEffort('claude-sonnet-5')).toBe(false);
    expect(claudeModelAllowsEffort('ccs-claude-a--other')).toBe(true);
    expect(getAvailableReasoningLevels('claude', 'auto/glm')).toEqual([]);
  });

  it('keeps explicit per-turn disables distinct from unspecified capabilities', () => {
    writeClaudeModelMapping({ sonnet: 'auto/glm',
      modelCapabilities: 'auto/*=effort;auto/glm=-effort;claude-opus-5=-max_effort' });
    expect(claudeModelAllowsEffort('claude-sonnet-5')).toBe(false);
    expect(isReasoningVisible('claude', 'claude-sonnet-5')).toBe(false);
    expect(getAvailableReasoningLevels('claude', 'claude-sonnet-5')).toEqual([]);
    expect(getAvailableReasoningLevels('claude', 'claude-opus-5').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(getAvailableReasoningLevels('claude', 'claude-haiku-4-5').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
  });

  it('ignores non-string cached capability values', () => {
    writeClaudeModelMapping({ modelCapabilities: 42 as unknown as string });
    expect(getAvailableReasoningLevels('claude', 'auto/glm').map(level => level.id))
      .toEqual(['low', 'medium', 'high']);
    writeClaudeModelMapping({ modelCapabilities: 'auto/glm=effort,max_effort' });
    expect(getAvailableReasoningLevels('claude', 'auto/glm').map(level => level.id))
      .toEqual(['low', 'medium', 'high', 'max']);
  });

  it('keeps the stored effort while the supplier mapping is pending', () => {
    writeClaudeModelMapping({ modelCapabilities: 'ccs-claude-a--glm=effort' });
    setSessionClaudeModelMappingPending(true);
    const onChange = vi.fn();
    const { result, rerender } = renderHook(() =>
      useReasoningEffortGuard('max', onChange, 'ccs-claude-a--glm', 'claude'));
    expect(onChange).not.toHaveBeenCalled();
    expect(result.current.currentLevel?.id).toBe('max');
    writeClaudeModelMapping({ modelCapabilities: 'ccs-claude-a--glm=effort,xhigh_effort,max_effort' });
    act(() => setSessionClaudeModelMappingPending(false));
    rerender();
    expect(onChange).not.toHaveBeenCalled();
    expect(result.current.currentLevel?.id).toBe('max');
  });

  it('corrects a stored effort once the confirmed session mapping disallows it', () => {
    writeClaudeModelMapping({ modelCapabilities: 'auto/glm=effort,xhigh_effort,max_effort' });
    setSessionClaudeModelMappingPending(true);
    const onChange = vi.fn();
    const { result, rerender } = renderHook(() =>
      useReasoningEffortGuard('max', onChange, 'auto/glm', 'claude'));
    expect(onChange).not.toHaveBeenCalled();
    expect(result.current.currentLevel?.id).toBe('max');
    writeClaudeModelMapping({ modelCapabilities: 'auto/glm=effort' });
    act(() => setSessionClaudeModelMappingPending(false));
    rerender();
    expect(onChange).toHaveBeenCalledWith('high');
    expect(result.current.currentLevel?.id).toBe('high');
  });
});

describe('isReasoningVisible', () => {
  beforeEach(() => localStorage.clear());

  it('hides the generic effort row for gemini — tiers live inside the model slugs', () => {
    expect(isReasoningVisible('gemini', 'gemini-3.7-flash-high')).toBe(false);
    expect(isReasoningVisible('gemini', 'auto')).toBe(false);
    expect(isReasoningVisible('gemini', undefined)).toBe(false);
  });

  it('keeps the existing per-provider contract', () => {
    expect(isReasoningVisible('claude', 'claude-opus-4-8')).toBe(true);
    expect(isReasoningVisible('claude', 'claude-haiku-4-5')).toBe(false);
    expect(isReasoningVisible('claude', undefined)).toBe(true);
    expect(isReasoningVisible('codex', 'gpt-5.3-codex')).toBe(true);
    expect(isReasoningVisible('kimi', 'kimi-k2')).toBe(true);
  });
});

describe('getAvailableReasoningLevels', () => {
  it('never offers max for gemini alongside the hidden row', () => {
    const levels = getAvailableReasoningLevels('gemini', 'gemini-3.7-flash-high');
    expect(levels.some((level) => level.id === 'max')).toBe(false);
  });
});

describe('omp catalog-driven effort levels', () => {
  const catalog = {
    models: [
      { id: 'anthropic/claude-opus-5-5', label: 'Opus', supportedReasoningEfforts: ['minimal', 'low', 'high', 'max'] },
      { id: 'openai/gpt-x', label: 'GPT X' },
      { id: 'misc/odd', label: 'Odd', supportedReasoningEfforts: ['minimal'] },
    ],
    roles: [
      { id: 'slow', label: 'Slow', description: 'anthropic/claude-opus-5-5:xhigh' },
      { id: 'smol', label: 'Smol', description: 'openai/gpt-x' },
      { id: 'ghost', label: 'Ghost', description: 'nowhere/none:high' },
    ],
  };
  const ids = (model?: string, provider = 'omp') =>
    getAvailableReasoningLevels(provider, model, catalog).map(level => level.id);
  const CLI_DEFAULT = ['low', 'medium', 'high', 'xhigh'];

  it('shows exactly the plugin levels the model lists, ignoring unknown ids', () => {
    expect(ids('anthropic/claude-opus-5-5')).toEqual(['low', 'high', 'max']);
  });

  it('resolves a role through its selector, stripping the :level suffix', () => {
    expect(ids('slow')).toEqual(['low', 'high', 'max']);
  });

  // `max` exists for few models, so it is only offered where omp lists it.
  it('offers what the other CLI providers offer when the model is not known', () => {
    expect(ids('auto')).toEqual(CLI_DEFAULT);
    expect(ids('ghost')).toEqual(CLI_DEFAULT);
    expect(ids('smol')).toEqual(CLI_DEFAULT);
    expect(ids('openai/gpt-x')).toEqual(CLI_DEFAULT);
    expect(ids('misc/odd')).toEqual(CLI_DEFAULT);
    expect(getAvailableReasoningLevels('omp', 'anthropic/claude-opus-5-5').map(level => level.id)).toEqual(CLI_DEFAULT);
  });

  it('leaves other providers unchanged', () => {
    expect(ids('anthropic/claude-opus-5-5', 'pi')).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(ids('anthropic/claude-opus-5-5', 'grok')).toEqual(['low', 'medium', 'high', 'xhigh']);
  });

  // The effort is shared by every provider: a model with [low, high, max] must
  // not turn an effort of xhigh into high for the provider the user returns to.
  it('shows the level omp will run with and leaves the stored effort alone', () => {
    const onChange = vi.fn();
    const { result } = renderHook(() => useReasoningEffortGuard('xhigh', onChange, 'anthropic/claude-opus-5-5', 'omp', catalog));
    expect(result.current.currentLevel?.id).toBe('high');
    expect(onChange).not.toHaveBeenCalled();
  });

  // The outcomes are the ones `omp --thinking <level>` reports for such models.
  it.each<[ReasoningEffort[], ReasoningEffort, ReasoningEffort]>([
    [['low', 'high', 'max'], 'max', 'max'],
    [['low', 'high', 'max'], 'xhigh', 'high'],
    [['low', 'high', 'max'], 'medium', 'low'],
    [['low', 'medium', 'high'], 'max', 'high'],
    [['medium', 'high'], 'low', 'medium'],
    [['high', 'max'], 'low', 'high'],
  ])('a model offering %j runs an effort of %s as %s', (offered, effort, expected) => {
    const levels = REASONING_LEVELS.filter(level => offered.includes(level.id));
    expect(resolveOmpReasoningLevel(effort, levels)?.id).toBe(expected);
  });
});
