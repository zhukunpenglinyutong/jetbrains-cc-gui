import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { setClaudeFollowUpSession, useClaudeFollowUpActivity } from './useClaudeFollowUpActivity';

describe('useClaudeFollowUpActivity', () => {
  afterEach(() => act(() => { setClaudeFollowUpSession(null); }));

  it('reads native activity that arrived before the chat subscribed', () => {
    setClaudeFollowUpSession('session-1');
    const { result } = renderHook(() => useClaudeFollowUpActivity('claude', 'session-1'));
    expect(result.current).toBe(true);
    act(() => { setClaudeFollowUpSession(null); });
    expect(result.current).toBe(false);
  });

  it('derives activity for the displayed session and provider', () => {
    setClaudeFollowUpSession('session-1');
    const { result, rerender } = renderHook(
      ({ provider, sessionId }) => useClaudeFollowUpActivity(provider, sessionId),
      { initialProps: { provider: 'claude', sessionId: 'session-1' as string | null } },
    );
    expect(result.current).toBe(true);
    rerender({ provider: 'claude', sessionId: 'session-2' });
    expect(result.current).toBe(false);
    rerender({ provider: 'codex', sessionId: 'session-1' });
    expect(result.current).toBe(false);
  });
});
