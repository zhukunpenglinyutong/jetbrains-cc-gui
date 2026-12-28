import { act, cleanup, renderHook } from '@testing-library/react';
import { useRef } from 'react';
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useAppChatController } from './useAppChatController';
import { afterEach, beforeEach, expect, vi } from 'vitest';
import { useModelProviderState } from './hooks/useModelProviderState';
import { UIStateProvider, useUIState } from './contexts/UIStateContext';
import { SessionProvider, useSession } from './contexts/SessionContext';
import { MessagesProvider, useMessages } from './contexts/MessagesContext';
import { TaskEventProvider } from './contexts/SubagentContext';
import { DialogProvider } from './contexts/DialogContext';
import { updateCodexReasoningCapabilities } from './utils/codexReasoningCapabilities';
import { setSessionClaudeModelMappingPending } from './utils/claudeModelMapping';
import { finishSessionTransition } from './utils/sessionTransitionState';
import { clearPendingStreamStart } from './utils/streamLifecycle';
import { resetSideQuestionState } from './utils/sideQuestionStore';

// Persistence timing is covered by useMessageQueue.recovery.test.ts; these tests isolate session transitions.
vi.mock('./hooks/useQueueRecovery', () => ({
  useQueueRecovery: () => ({
    enabled: false,
    ready: false,
    status: 'unbound',
    generation: 0,
    candidates: [],
    request: vi.fn(),
    retry: vi.fn(),
  }),
}));
export const t = ((key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key) as TFunction;
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, options?: { defaultValue?: string }) => options?.defaultValue ?? key }),
}));

export function Providers({ children }: { children: ReactNode }) {
  return <UIStateProvider><SessionProvider><MessagesProvider><TaskEventProvider><DialogProvider>
    {children}
  </DialogProvider></TaskEventProvider></MessagesProvider></SessionProvider></UIStateProvider>;
}

export function useController(provider: 'claude' | 'codex' = 'codex') {
  const model = useModelProviderState({ addToast: vi.fn(), t });
  // The registered window callbacks read the live provider through this ref.
  // Align it with the provider this harness simulates: the hook's own ref
  // follows the model state's default provider, so a Codex-only steer rule
  // would otherwise run against a Claude ref and never be exercised.
  const providerRef = useRef<string>(provider);
  providerRef.current = provider;
  return useAppChatController({
    model: { ...model, currentProvider: provider, currentProviderRef: providerRef,
      selectedModel: provider === 'codex' ? 'native-model' : 'claude-opus-5',
      reasoningEffort: provider === 'codex' ? 'ultra' : 'high',
      currentSdkInstalled: true, sdkStatusLoading: false },
    applyHistoryModel: vi.fn(), setPermissionDialogTimeoutSeconds: vi.fn(),
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  act(() => setSessionClaudeModelMappingPending(false));
  localStorage.clear();
  finishSessionTransition();
  clearPendingStreamStart();
  window.__sessionTransitioning = false;
  window.__sessionTransitionToken = undefined;
  window.__minAcceptedUpdateSequence = 0;
  window.__deferredTransitionUpdateMessages = null;
  window.sendToJava = vi.fn();
  resetSideQuestionState();
  updateCodexReasoningCapabilities([{ id: 'native-model', supportedReasoningEfforts: ['high', 'ultra'] }]);
});

export function lastRequest(event: string): Record<string, string> {
  const call = vi.mocked(window.sendToJava!).mock.calls.filter(([line]) => line.startsWith(`${event}:`)).at(-1);
  expect(call).toBeDefined();
  return JSON.parse(call![0].slice(event.length + 1));
}

export function sentTurns(): string[] {
  return vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line).filter(line => line.startsWith('send_message'));
}

export function renderSessionController(provider: 'claude' | 'codex' = 'claude') {
  const hook = renderHook(() => ({
    controller: useController(provider),
    session: useSession(),
    messages: useMessages(),
    ui: useUIState(),
  }), { wrapper: Providers });
  act(() => {
    window.setSessionId?.('old-session');
    hook.result.current.messages.setMessages([{ type: 'user', content: 'old conversation' }]);
  });
  return hook;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});
