import { expect, vi } from 'vitest';
import type { UseMessageSenderOptions } from './useMessageSender';

const t = ((key: string, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key) as UseMessageSenderOptions['t'];

export const createOptions = (overrides: Partial<UseMessageSenderOptions> = {}): UseMessageSenderOptions => ({
  t,
  addToast: vi.fn(),
  currentProvider: 'claude',
  selectedModel: 'claude-opus-4-8',
  permissionMode: 'default',
  reasoningEffort: 'high',
  codexFastMode: 'normal',
  codexNativeAutoReviewAvailable: true,
  selectedAgent: null,
  sdkStatusLoading: false,
  currentSdkInstalled: true,
  chatInputRef: { current: null },
  messagesContainerRef: { current: null },
  isUserAtBottomRef: { current: true },
  userPausedRef: { current: false },
  isStreamingRef: { current: false },
  setMessages: vi.fn(),
  setLoading: vi.fn(),
  setLoadingStartTime: vi.fn(),
  setStreamingActive: vi.fn(),
  setSettingsInitialTab: vi.fn(),
  setCurrentView: vi.fn(),
  forceCreateNewSession: vi.fn(),
  handleModeSelect: vi.fn(),
  longContextEnabled: false,
  openContextUsageDialog: vi.fn(),
  closeContextUsageDialog: vi.fn().mockReturnValue(true),
  startCodexCompaction: vi.fn(),
  ...overrides,
});

export const getBridgePayload = (eventName: string) => {
  const calls = vi.mocked(window.sendToJava!).mock.calls.map(([line]) => line);
  const prefix = `${eventName}:`;
  const sendCall = calls.find((call: string) => call.startsWith(prefix));
  expect(sendCall).toBeTruthy();
  return JSON.parse(sendCall!.substring(prefix.length));
};
