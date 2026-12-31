import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AddToast } from '../../../components/Toast';
import { useDialogManagement } from '../../useDialogManagement';
import { registerPermissionCallbacks } from './permissionCallbacks';
import { sendBridgeEvent } from '../../../utils/bridge';

vi.mock('../../../utils/bridge', () => ({ sendBridgeEvent: vi.fn() }));
const t = ((key: string) => key) as TFunction;
const payload = (dialogToken: string) => JSON.stringify({
  channelId: 'C', requestId: 'C', dialogToken, deadlineMs: 10_000,
  toolName: 'test', inputs: {}, questions: [],
});
const cases = [
  { kind: 'permission', current: 'currentPermissionRequest', close: 'forceClosePermissionDialog' },
  { kind: 'askUserQuestion', current: 'currentAskUserQuestionRequest', close: 'forceCloseAskUserQuestionDialog' },
  { kind: 'planApproval', current: 'currentPlanApprovalRequest', close: 'forceClosePlanApprovalDialog' },
] as const;

function registerDialogCallbacks(dialogs: ReturnType<typeof useDialogManagement>) {
  registerPermissionCallbacks({ ...dialogs, addToast: vi.fn(),
    currentProviderRef: { current: 'codex' }, currentSessionIdRef: { current: null } });
}

afterEach(() => {
  vi.useRealTimers();
  delete window.onCodexRuntimeEvent;
  delete window.__pendingCodexRuntimeEvents;
  delete window.__pendingDialogEvents;
  delete window.showPermissionDialog;
  delete window.showAskUserQuestionDialog;
  delete window.showPlanApprovalDialog;
  delete window.forceClosePermissionDialog;
  delete window.forceCloseAskUserQuestionDialog;
  delete window.forceClosePlanApprovalDialog;
  vi.clearAllMocks();
});

describe.each(cases)('$kind bootstrap delivery', ({ kind, current, close }) => {
  it('drains show, close-all, fresh show in their original order', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    window.__pendingDialogEvents = [
      { kind, type: 'show', payload: payload('old') },
      { kind, type: 'close', targetId: null },
      { kind, type: 'show', payload: payload('new') },
    ];
    act(() => { registerDialogCallbacks(result.current); });
    expect(result.current[current]?.dialogToken).toBe('new');
    expect(window.__pendingDialogEvents).toEqual([]);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('acknowledges the exact token only after consuming the queued close', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    window.__pendingDialogEvents = [
      { kind, type: 'close', targetId: 'C', dialogToken: 'old' },
      { kind, type: 'show', payload: payload('old') },
    ];
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    act(() => { registerDialogCallbacks(result.current); });
    expect(result.current[current]).toBeNull();
    expect(sendBridgeEvent).toHaveBeenCalledWith('dialog_delivery_ack', JSON.stringify({
      functionName: close, targetId: 'C', dialogToken: 'old',
    }));
  });
});

it('echoes the request token in all three response types', () => {
  const { result } = renderHook(() => useDialogManagement({ t }));
  const request = JSON.parse(payload('response-token'));
  act(() => {
    result.current.openPermissionDialog(request);
    result.current.openAskUserQuestionDialog(request);
    result.current.openPlanApprovalDialog(request);
  });
  act(() => {
    result.current.handlePermissionApprove('C');
    result.current.handleAskUserQuestionSubmit('C', {});
    result.current.handlePlanApprovalApprove('C', 'default');
  });
  expect(vi.mocked(sendBridgeEvent).mock.calls.map(([event, json]) => [event, JSON.parse(json!).dialogToken]))
    .toEqual([
      ['permission_decision', 'response-token'],
      ['ask_user_question_response', 'response-token'],
      ['plan_approval_response', 'response-token'],
    ]);
});

it('shows native warnings for the current Codex root without changing loading or sending a reply', () => {
  const { result } = renderHook(() => useDialogManagement({ t }));
  const addToast = vi.fn();
  const currentProviderRef = { current: 'codex' };
  const currentSessionIdRef = { current: 'warning-root' as string | null };
  const options = { ...result.current, addToast, currentProviderRef, currentSessionIdRef };
  act(() => { registerPermissionCallbacks(options); });
  const emit = (rootThreadId: string | null, message: string) => act(() => window.onCodexRuntimeEvent?.(JSON.stringify({
    kind: 'nativeWarning', rootThreadId, threadId: rootThreadId,
    payload: { message, willRetry: true },
  })));
  emit('warning-root', 'Native upstream retry reason');
  emit(null, 'The native configuration contains a deprecated setting');
  emit('other-root', 'Other chat warning');
  currentProviderRef.current = 'claude';
  emit('warning-root', 'Previous provider warning');
  expect(addToast).toHaveBeenCalledTimes(2);
  expect(addToast).toHaveBeenCalledWith('Native upstream retry reason', 'warning');
  expect(addToast).toHaveBeenCalledWith('The native configuration contains a deprecated setting', 'warning');
  expect(sendBridgeEvent).not.toHaveBeenCalled();
  expect(result.current.currentPermissionRequest).toBeNull();
});

it.each([
  ['configWarning', 'Codex is ignoring 3 unrecognized configuration settings. Check for typos or deprecated settings.'],
  ['deprecationNotice', 'Full-history hydration is deprecated for paginated threads'],
  ['guardianWarning', 'Automatic approval review approved (risk: low, authorization: high): Read the requested directory.'],
  ['guardianWarning', 'Automatic approval review denied (risk: high): The action is outside the requested scope.'],
  ['warning', 'Model metadata for `kimi-k3` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.'],
  ['warning', 'Long threads can make the model less accurate.'],
])('keeps Codex %s quiet while subscribers still receive it: %s', (method, message) => {
  const { result } = renderHook(() => useDialogManagement({ t }));
  const addToast = vi.fn();
  const onEvent = vi.fn();
  const event = { kind: 'nativeWarning', channelId: 'C', sessionEpoch: 'epoch', rootThreadId: 'root', threadId: 'root',
    payload: { method, message } };
  window.__pendingCodexRuntimeEvents = [JSON.stringify(event)];
  window.addEventListener('codex-runtime-event', onEvent);
  try {
    act(() => registerPermissionCallbacks({ ...result.current, addToast,
      currentProviderRef: { current: 'codex' }, currentSessionIdRef: { current: 'root' } }));
    act(() => window.onCodexRuntimeEvent?.(JSON.stringify(event)));
    expect(addToast).not.toHaveBeenCalled();
    expect(onEvent).toHaveBeenCalledTimes(2);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    expect(result.current.currentPermissionRequest).toBeNull();
  } finally {
    window.removeEventListener('codex-runtime-event', onEvent);
  }
});

describe('Codex CLI version notice', () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
  });

  const translated = ((key: string, options: { version?: string; minimumVersion?: string }) =>
    `${key}|${options.version}|${options.minimumVersion}`) as unknown as TFunction;

  const setup = () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const display = vi.fn().mockResolvedValue(true);
    let delivery: Promise<boolean> | undefined;
    const addToast: AddToast = (message, type, _action, gate) => {
      delivery = gate?.(() => display(message, type), new AbortController().signal);
    };
    const currentProviderRef = { current: 'codex' };
    act(() => registerPermissionCallbacks({ ...result.current, addToast,
      currentProviderRef, currentSessionIdRef: { current: 'root' } }, () => translated));
    const emit = async (version: string, { channelId = 'C', sessionEpoch = 'epoch', rootThreadId = null as string | null,
      minimumVersion = '0.160.0', noticeShown = false } = {}) => {
      delivery = undefined;
      act(() => window.onCodexRuntimeEvent?.(JSON.stringify({ kind: 'nativeWarning', channelId, sessionEpoch,
        rootThreadId, payload: { method: 'cliVersionOutdated', version, minimumVersion, noticeShown,
          message: `Codex CLI ${version} is older than ${minimumVersion}.` } })));
      await delivery;
    };
    return { display, emit, currentProviderRef };
  };

  it('is not scoped to a conversation, since the service can still report an earlier root', async () => {
    const { display, emit } = setup();
    await emit('0.159.0', { rootThreadId: 'earlier-root' });
    expect(display).toHaveBeenCalledTimes(1);
  });

  it('waits for Codex to be the selected provider without consuming the notice', async () => {
    const { display, emit, currentProviderRef } = setup();
    currentProviderRef.current = 'claude';
    await emit('0.159.0');
    expect(display).not.toHaveBeenCalled();
    currentProviderRef.current = 'codex';
    await emit('0.159.0');
    expect(display).toHaveBeenCalledTimes(1);
  });

  it('shows a localized notice with the versions', async () => {
    const { display, emit } = setup();
    await emit('0.159.0');
    expect(display).toHaveBeenCalledExactlyOnceWith('chat.codexCliOutdated|0.159.0|0.160.0', 'warning');
    expect(sendBridgeEvent).toHaveBeenCalledExactlyOnceWith('codex_cli_notice_shown', '0.159.0/0.160.0');
  });

  it('does not repeat when the runtime restarts with the same CLI, however much later', async () => {
    const { display, emit } = setup();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T00:00:00Z'));
    await emit('0.159.0');
    await emit('0.159.0');
    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    await emit('0.159.0', { sessionEpoch: 'next-epoch' });
    expect(display).toHaveBeenCalledTimes(1);
  });

  it('does not repeat in other chat tabs', async () => {
    const first = setup();
    await first.emit('0.159.0');
    const second = setup();
    await second.emit('0.159.0', { channelId: 'other-channel' });
    expect(first.display).toHaveBeenCalledTimes(1);
    expect(second.display).not.toHaveBeenCalled();
  });

  it('notices a different CLI or a raised minimum version', async () => {
    const { display, emit } = setup();
    await emit('0.159.0');
    await emit('0.158.0');
    await emit('0.159.0', { minimumVersion: '0.170.0' });
    expect(display).toHaveBeenCalledTimes(3);
  });

  it('does not persist a cancelled display and allows another attempt', async () => {
    const { display, emit } = setup();
    display.mockResolvedValueOnce(false);
    await emit('0.159.0');
    expect(localStorage.length).toBe(0);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    await emit('0.159.0');
    expect(display).toHaveBeenCalledTimes(2);
    expect(sendBridgeEvent).toHaveBeenCalledTimes(1);
  });

  it('does not record a notice if the provider changes before the first visible frame', async () => {
    const { display, emit, currentProviderRef } = setup();
    display.mockImplementationOnce(async () => {
      currentProviderRef.current = 'claude';
      return true;
    });
    await emit('0.159.0');
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    currentProviderRef.current = 'codex';
    await emit('0.159.0');
    expect(display).toHaveBeenCalledTimes(2);
    expect(sendBridgeEvent).toHaveBeenCalledTimes(1);
  });

  it('keeps concurrent deliveries distinct within a tab when Web Locks are denied', async () => {
    const { display, emit } = setup();
    vi.stubGlobal('navigator', { locks: { request: vi.fn().mockRejectedValue(new Error('denied')) } });
    await Promise.all([emit('0.159.0'), emit('0.159.0'), emit('0.158.0')]);
    expect(display).toHaveBeenCalledTimes(2);
    expect(JSON.parse(localStorage.getItem('codex-cli-notices:v1')!))
      .toEqual(['0.159.0/0.160.0', '0.158.0/0.160.0']);
  });

  it('honors the IDE receipt in a new browser and still publishes the runtime event', async () => {
    const { display, emit } = setup();
    const listener = vi.fn();
    window.addEventListener('codex-runtime-event', listener, { once: true });
    await emit('0.159.0', { noticeShown: true });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(display).not.toHaveBeenCalled();
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    await emit('0.159.0', { minimumVersion: '0.170.0' });
    expect(display).toHaveBeenCalledTimes(1);
  });

  it('bounds both histories and recovers from a malformed cache', async () => {
    const { display, emit } = setup();
    localStorage.setItem('codex-cli-notices:v1', '{');
    await emit('invalid');
    expect(display).not.toHaveBeenCalled();
    for (let patch = 0; patch < 65; patch++) await emit('0.153.' + patch);
    expect(localStorage.length).toBe(1);
    expect(JSON.parse(localStorage.getItem('codex-cli-notices:v1')!)).toHaveLength(64);
    await emit('0.153.1');
    expect(display).toHaveBeenCalledTimes(65);
    await emit('0.153.0');
    expect(display).toHaveBeenCalledTimes(66);
  });

  it.each(['getItem', 'setItem'] as const)('still shows once per window when %s fails', async method => {
    vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new Error('denied'); });
    const { display, emit } = setup();
    await emit('0.159.0');
    await emit('0.159.0');
    expect(display).toHaveBeenCalledTimes(1);
  });
});

it('does not consume an error notice while another session or provider is selected', () => {
  const { result } = renderHook(() => useDialogManagement({ t }));
  const addToast = vi.fn();
  const currentProviderRef = { current: 'claude' };
  const currentSessionIdRef = { current: 'other-root' as string | null };
  act(() => registerPermissionCallbacks({ ...result.current, addToast, currentProviderRef, currentSessionIdRef }));
  const emit = () => act(() => window.onCodexRuntimeEvent?.(JSON.stringify({ kind: 'nativeWarning', rootThreadId: 'root',
    payload: { message: 'Upstream request failed' } })));
  emit();
  currentProviderRef.current = 'codex';
  emit();
  currentSessionIdRef.current = 'root';
  emit();
  expect(addToast).toHaveBeenCalledTimes(1);
});

it('offers confirm and cancel for MCP user verification and maps cancel to the native union', () => {
  const { result } = renderHook(() => useDialogManagement({ t }));
  act(() => { registerDialogCallbacks(result.current); });
  act(() => {
    window.onCodexRuntimeEvent?.(JSON.stringify({
      kind: 'interactionRequested',
      channelId: 'C',
      interactionKey: 'verification-key',
      dialogToken: 'verification-token',
      deliverySequence: 2,
      payload: {
        method: 'mcpServer/elicitation/request',
        params: {
          serverName: 'fixture',
          request: { mode: 'userVerification', message: 'Verify this server?' },
        },
      },
    }));
  });
  expect(result.current.currentAskUserQuestionRequest?.questions[0]?.options.map(option => option.label))
    .toEqual(['Confirm', 'Cancel']);
  act(() => {
    result.current.handleAskUserQuestionSubmit('verification-key', {
      __codex_user_verification__: 'Cancel',
    });
  });
  const call = vi.mocked(sendBridgeEvent).mock.calls.find(([event]) => event === 'codex_interaction_response');
  expect(call).toBeDefined();
  expect(JSON.parse(call![1] as string).result).toEqual({ action: 'cancel', content: null });
});

describe('MCP tool-call approval with an empty form schema (issue 2079)', () => {
  const meta = { codex_approval_kind: 'mcp_tool_call' };

  function requestElicitation(requestedSchema: unknown) {
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'mcp-key',
        dialogToken: 'mcp-token',
        deliverySequence: 1,
        payload: {
          method: 'mcpServer/elicitation/request',
          params: {
            serverName: 'noop',
            request: { mode: 'form', message: 'Allow the noop tool?', _meta: meta, requestedSchema },
          },
        },
      }));
    });
    return result;
  }

  function sentResult() {
    const call = vi.mocked(sendBridgeEvent).mock.calls.find(([event]) => event === 'codex_interaction_response');
    return call ? JSON.parse(call[1] as string).result : undefined;
  }

  const emptySchema = { type: 'object', properties: {} };

  it('offers Allow and Deny instead of an unsupported-format dialog', () => {
    const result = requestElicitation(emptySchema);
    const questions = result.current.currentAskUserQuestionRequest?.questions;
    expect(questions).toHaveLength(1);
    expect(questions?.[0]?.question).toBe('Allow the noop tool?');
    expect(questions?.[0]?.options.map(option => option.label)).toEqual(['Allow', 'Deny']);
  });

  it('maps Allow to a one-time accept without echoing _meta', () => {
    const result = requestElicitation(emptySchema);
    const id = result.current.currentAskUserQuestionRequest!.questions[0]!.id!;
    act(() => { result.current.handleAskUserQuestionSubmit('mcp-key', { [id]: 'Allow' }); });
    expect(sentResult()).toEqual({ action: 'accept', content: {} });
  });

  it('does not widen Allow when the request offers a string persist mode', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested', channelId: 'C', interactionKey: 'mcp-key', dialogToken: 'mcp-token',
        deliverySequence: 1,
        payload: { method: 'mcpServer/elicitation/request', params: {
          serverName: 'plugin', mode: 'form', message: 'Allow?', requestedSchema: emptySchema,
          _meta: { codex_approval_kind: 'mcp_tool_call', persist: 'session' } } },
      }));
    });
    const id = result.current.currentAskUserQuestionRequest!.questions[0]!.id!;
    act(() => { result.current.handleAskUserQuestionSubmit('mcp-key', { [id]: 'Allow' }); });
    expect(sentResult()._meta).toBeUndefined();
  });

  it('does not offer Allow for a tool suggestion, which Allow could not install', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested', channelId: 'C', interactionKey: 'mcp-key', dialogToken: 'mcp-token',
        deliverySequence: 1,
        payload: { method: 'mcpServer/elicitation/request', params: {
          serverName: 'plugin', mode: 'form', message: 'Install?', requestedSchema: emptySchema,
          _meta: { codex_approval_kind: 'tool_suggestion', persist: 'always' } } },
      }));
    });
    expect(result.current.currentAskUserQuestionRequest?.questions).toEqual([]);
  });

  it('restricts the Allow/Deny question to its two options', () => {
    const result = requestElicitation(emptySchema);
    expect(result.current.currentAskUserQuestionRequest?.questions[0]?.choiceOnly).toBe(true);
  });

  it('maps Deny to decline without content', () => {
    const result = requestElicitation(emptySchema);
    const id = result.current.currentAskUserQuestionRequest!.questions[0]!.id!;
    act(() => { result.current.handleAskUserQuestionSubmit('mcp-key', { [id]: 'Deny' }); });
    expect(sentResult()).toEqual({ action: 'decline', content: null });
  });

  it('does not treat free text as an approval', () => {
    const result = requestElicitation(emptySchema);
    const id = result.current.currentAskUserQuestionRequest!.questions[0]!.id!;
    act(() => { result.current.handleAskUserQuestionSubmit('mcp-key', { [id]: 'sure, go ahead' }); });
    expect(sentResult().action).toBe('decline');
  });

  it('maps closing the dialog to cancel', () => {
    const result = requestElicitation(emptySchema);
    act(() => { result.current.handleAskUserQuestionCancel('mcp-key'); });
    expect(sentResult()).toEqual({ action: 'cancel', content: null, _meta: meta });
  });

  it('still reports malformed schemas as invalid question data', () => {
    expect(requestElicitation(undefined).current.currentAskUserQuestionRequest?.questions).toEqual([]);
    expect(requestElicitation({ type: 'object' }).current.currentAskUserQuestionRequest?.questions).toEqual([]);
  });

  it('keeps one question per field for a normal form', () => {
    const result = requestElicitation({ type: 'object', properties: { name: { type: 'string' } } });
    const questions = result.current.currentAskUserQuestionRequest?.questions;
    expect(questions?.map(question => question.id)).toEqual(['name']);
  });
});

describe('Codex command approval suggestions', () => {
  const ruleDecision = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };

  function requestCommandApproval(params: Record<string, unknown>) {
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'approval-key',
        dialogToken: 'approval-token',
        deliverySequence: 1,
        payload: { method: 'item/commandExecution/requestApproval', params },
      }));
    });
    return result.current.currentPermissionRequest?.suggestions;
  }

  it('keeps the advertised decision list as-is instead of appending the proposed rule twice', () => {
    expect(requestCommandApproval({
      command: 'git status',
      availableDecisions: ['accept', ruleDecision, 'cancel'],
      proposedExecpolicyAmendment: ['git', 'status'],
    })).toEqual(['accept', ruleDecision, 'cancel']);
  });

  it('still offers the proposed rule when the server advertises no decision list', () => {
    expect(requestCommandApproval({
      command: 'git status',
      proposedExecpolicyAmendment: ['git', 'status'],
    })).toEqual(['accept', 'acceptForSession', 'decline', ruleDecision]);
  });

  it('binds a Codex item to its native thread and turn, preferring the event over params', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        itemId: 'codex-item-42',
        threadId: 'thread-A',
        interactionKey: 'approval-key',
        dialogToken: 'approval-token',
        deliverySequence: 1,
        payload: { method: 'item/commandExecution/requestApproval', params: {
          command: 'npm test', turn_id: 'turn-7', threadId: 'thread-B',
        } },
      }));
    });
    expect(result.current.currentPermissionRequest?.toolUseId).toBe('codex-item-42');
    expect(result.current.currentPermissionRequest?.codexOrigin).toEqual({ threadId: 'thread-A', turnId: 'turn-7' });
  });

  it('keeps a single web card across page replacement in both arrival orders and preserves the earlier deadline', () => {
    // Order 1: old fallback token arrives first, then fresh replay token arrives second.
    const first = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(first.result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'file-key',
        dialogToken: 'old-token',
        dialogTokenVersion: 1,
        deliverySequence: 3,
        payload: { method: 'item/fileChange/requestApproval', params: { deadlineAt: 10_000 } },
      }));
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'file-key',
        dialogToken: 'fresh-token',
        dialogTokenVersion: 2,
        deliverySequence: 3,
        payload: { method: 'item/fileChange/requestApproval', params: { deadlineAt: 50_000 } },
      }));
    });
    expect(first.result.current.currentPermissionRequest?.dialogToken).toBe('fresh-token');
    expect(first.result.current.currentPermissionRequest?.deadlineMs).toBe(10_000);
    act(() => { first.result.current.handlePermissionSkip('C'); });
    expect(first.result.current.currentPermissionRequest).toBeNull();

    // Order 2: fresh replay token arrives first, then delayed old fallback token arrives second.
    const second = renderHook(() => useDialogManagement({ t }));
    act(() => { registerDialogCallbacks(second.result.current); });
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'file-key',
        dialogToken: 'fresh-token',
        dialogTokenVersion: 2,
        deliverySequence: 4,
        payload: { method: 'item/fileChange/requestApproval', params: { deadlineAt: 50_000 } },
      }));
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'file-key',
        dialogToken: 'old-token',
        dialogTokenVersion: 1,
        deliverySequence: 4,
        payload: { method: 'item/fileChange/requestApproval', params: { deadlineAt: 10_000 } },
      }));
    });
    expect(second.result.current.currentPermissionRequest?.dialogToken).toBe('fresh-token');
    expect(second.result.current.currentPermissionRequest?.deadlineMs).toBe(10_000);
    act(() => { second.result.current.handlePermissionSkip('C'); });
    expect(second.result.current.currentPermissionRequest).toBeNull();

    // Delayed old copy arriving AFTER the user already denied the fresh card must not reopen a duplicate.
    act(() => {
      window.onCodexRuntimeEvent?.(JSON.stringify({
        kind: 'interactionRequested',
        channelId: 'C',
        interactionKey: 'file-key',
        dialogToken: 'late-old-token',
        dialogTokenVersion: 1,
        deliverySequence: 4,
        payload: { method: 'item/fileChange/requestApproval', params: { deadlineAt: 10_000 } },
      }));
    });
    expect(second.result.current.currentPermissionRequest).toBeNull();
  });

  it('forwards interactionDecisionRecorded without opening a permission dialog or sending delivery ack', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const received = vi.fn();
    window.addEventListener('codex-runtime-event', received);
    try {
      act(() => { registerDialogCallbacks(result.current); });
      act(() => {
        window.onCodexRuntimeEvent?.(JSON.stringify({
          kind: 'interactionDecisionRecorded',
          channelId: 'C',
          threadId: 'thread-1',
          turnId: 'turn-1',
          itemId: 'item-1',
          interactionKey: 'native-key',
          deliverySequence: 5,
          decision: 'accept',
          timedOut: false,
          payload: {
            method: 'item/fileChange/requestApproval',
            params: { proposedChanges: [{ path: 'src/app.ts', kind: 'update' }] },
          },
        }));
      });
      expect(result.current.currentPermissionRequest).toBeNull();
      expect(received).toHaveBeenCalledTimes(1);
      expect(sendBridgeEvent).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('codex-runtime-event', received);
    }
  });
});

describe('Codex permission delivery during page replacement', () => {
  const emit = (key: string, version: number, resolved = false, deadlineAt = Date.now() + 90_000, sequence = 3) =>
    window.onCodexRuntimeEvent?.(JSON.stringify({
      kind: resolved ? 'interactionResolved' : 'interactionRequested', resolved,
      channelId: 'C', interactionKey: key, dialogToken: key + version, dialogTokenVersion: version,
      deliverySequence: sequence, payload: { method: 'item/fileChange/requestApproval', params: { deadlineAt } },
    }));
  const acknowledge = (fields: Record<string, unknown>) => {
    act(() => {
      window.dispatchEvent(new CustomEvent('codex-interaction-response', {
        detail: JSON.stringify({ interactionKey: 'B', dialogToken: 'B1', ...fields }),
      }));
    });
  };
  const stale = { error: 'Unknown or stale Codex interaction', code: 'STALE_DIALOG_TOKEN', retryable: false };
  const shown = () => vi.mocked(sendBridgeEvent).mock.calls
    .filter(([event]) => event === 'codex_interaction_delivery_ack')
    .map(([, payload]) => JSON.parse(payload!))
    .filter(ack => ack.phase === 'show')
    .map(ack => ack.dialogToken);
  function submit() {
    const deadline = Date.now() + 20_000;
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => {
      registerDialogCallbacks(result.current);
      emit('B', 1, false, deadline);
    });
    act(() => { result.current.handlePermissionSkip('C'); });
    return { result, deadline };
  }

  it.each(['before', 'after'])('recovers a rotated token arriving %s rejection of the old answer', order => {
    const { result, deadline } = submit();
    if (order === 'before') act(() => { emit('B', 3); emit('B', 2); });
    expect(result.current.currentPermissionRequest).toBeNull();
    expect(shown()).toEqual(['B1']);
    acknowledge(stale);
    if (order === 'after') act(() => { emit('B', 1); emit('B', 3); emit('B', 2); });

    expect(result.current.currentPermissionRequest).toMatchObject({ dialogToken: 'B3', deadlineMs: deadline });
    expect(shown()).toEqual(['B1', 'B3']);
    act(() => { result.current.handlePermissionSkip('C'); });
    acknowledge(stale);
    acknowledge({ dialogToken: 'B3' });
    act(() => { emit('B', 4); });
    expect(result.current.currentPermissionRequest).toBeNull();
    expect(shown()).toEqual(['B1', 'B3']);
  });

  it.each([
    {},
    { error: 'retired', retryable: false },
    { error: 'timeout', deliveryUnconfirmed: true, retryable: false },
    { error: 'file changed', code: 'FILE_REVIEW_DECLINED', retryable: false },
  ])('discards the buffered replay after a terminal result %j', outcome => {
    const { result } = submit();
    act(() => { emit('B', 2); });
    acknowledge(outcome);
    act(() => { emit('B', 3); });
    expect(result.current.currentPermissionRequest).toBeNull();
    expect(shown()).toEqual(['B1']);
  });

  it('preserves an earlier deadline on a delayed copy while waiting for the old response', () => {
    const { result } = submit();
    const deadline = Date.now() + 10_000;
    act(() => { emit('B', 3); emit('B', 2, false, deadline); });
    acknowledge(stale);
    expect(result.current.currentPermissionRequest).toMatchObject({ dialogToken: 'B3', deadlineMs: deadline });
    expect(shown()).toEqual(['B1', 'B3']);
  });

  it('prefers a newer token when retrying a failed transport', () => {
    const { result } = submit();
    act(() => { emit('B', 2); });
    acknowledge({ error: 'daemon is unavailable' });
    expect(result.current.currentPermissionRequest?.dialogToken).toBe('B2');
    expect(shown()).toEqual(['B1', 'B2']);
  });

  it.each(['before', 'after'])('respects a runtime close delivered %s the refreshed token', order => {
    const { result } = submit();
    if (order === 'before') act(() => { emit('B', 2, true); });
    act(() => { emit('B', 2); });
    if (order === 'after') act(() => { emit('B', 2, true); });
    acknowledge(stale);
    act(() => { emit('B', 3); });
    expect(result.current.currentPermissionRequest).toBeNull();
    expect(shown()).toEqual(['B1']);
    // A new delivery sequence is independent even when the interaction key is reused.
    act(() => { emit('B', 4, false, Date.now() + 90_000, 4); });
    expect(result.current.currentPermissionRequest?.dialogToken).toBe('B4');
  });

  it.each(['before', 'after'])('retires the exact replay when its receipt arrives %s it on a fresh page', order => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const receipt = () => window.onCodexRuntimeEvent?.(JSON.stringify({
      kind: 'interactionDecisionRecorded', interactionKey: 'B', channelId: 'C', deliverySequence: 3,
      decision: 'accept', payload: { method: 'item/fileChange/requestApproval' },
    }));
    act(() => { registerDialogCallbacks(result.current); });
    if (order === 'before') act(() => { receipt(); });
    act(() => { emit('B', 2); });
    if (order === 'after') {
      expect(result.current.currentPermissionRequest?.dialogToken).toBe('B2');
      act(() => { receipt(); });
    }
    act(() => { emit('B', 3); });
    expect(result.current.currentPermissionRequest).toBeNull();
    expect(sendBridgeEvent).toHaveBeenCalledTimes(order === 'before' ? 0 : 1);
    expect(shown()).toEqual(order === 'before' ? [] : ['B2']);

    act(() => { emit('B', 4, false, Date.now() + 90_000, 4); receipt(); });
    expect(result.current.currentPermissionRequest?.dialogToken).toBe('B4');
  });

  it('does not revive a stale submission after its original deadline', () => {
    const { result, deadline } = submit();
    acknowledge(stale);
    vi.useFakeTimers();
    vi.setSystemTime(deadline + 1);
    act(() => { emit('B', 2); });
    expect(result.current.currentPermissionRequest).toBeNull();
    expect(shown()).toEqual(['B1']);
  });

  it.each([[1, 2], [2, 1]])('keeps queue order when A retires and B (%i then %i) and C refresh in one batch',
    (first, second) => {
      const { result } = renderHook(() => useDialogManagement({ t }));
      act(() => {
        registerDialogCallbacks(result.current);
        emit('A', 1);
        emit('B', first);
        emit('C', 1);
        emit('A', 1, true);
        emit('C', 2);
        emit('B', second);
      });
      expect(result.current.currentPermissionRequest?.dialogToken).toBe('B2');
      act(() => { result.current.handlePermissionSkip('C'); });
      expect(result.current.currentPermissionRequest?.dialogToken).toBe('C2');
      act(() => { result.current.handlePermissionSkip('C'); });
      expect(result.current.currentPermissionRequest).toBeNull();
      expect(shown()).toEqual(first === 1 ? ['A1', 'B1', 'C1', 'C2', 'B2'] : ['A1', 'B2', 'C1', 'C2']);
    });
});
