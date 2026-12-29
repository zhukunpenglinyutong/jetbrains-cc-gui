import { act, renderHook } from '@testing-library/react';
import type { TFunction } from 'i18next';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openBrowserExternal, sendBridgeEvent } from '../utils/bridge';
import { readDialogDraft, writeDialogDraft } from '../utils/dialogStateStorage';
import { useDialogManagement } from './useDialogManagement';

vi.mock('../utils/bridge', () => ({ sendBridgeEvent: vi.fn(), openBrowserExternal: vi.fn() }));

const t = ((key: string) => key) as unknown as TFunction;
const request = (dialogToken: string) => ({
  channelId: 'shared',
  requestId: 'shared',
  toolName: 'command',
  inputs: { requested_permissions: { network: { enabled: true } } },
  questions: [],
  dialogToken,
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendBridgeEvent).mockReturnValue(true);
});

describe('permission dispatch', () => {
  it.each([
    ['handlePermissionApprove', true, false, null],
    ['handlePermissionApproveAlways', true, true, null],
    ['handlePermissionSkip', false, false, 'permission.userDenied'],
    ['handlePermissionCancel', false, false, 'permission.userCancelled'],
  ] as const)('retries %s before allowing a queued request through', (action, allow, remember, rejectMessage) => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const first = request('first');
    const second = request('second');
    act(() => {
      result.current.openPermissionDialog(first);
      result.current.openPermissionDialog(second);
    });

    vi.mocked(sendBridgeEvent).mockReturnValueOnce(false);
    act(() => { expect(result.current[action]('shared')).toBe(false); });
    expect(result.current.currentPermissionRequest).toBe(first);

    act(() => { expect(result.current[action]('shared')).toBeUndefined(); });
    expect(result.current.currentPermissionRequest).toBe(second);
    const payload = JSON.stringify({ channelId: 'shared', dialogToken: 'first', allow, remember, rejectMessage });
    expect(vi.mocked(sendBridgeEvent).mock.calls).toEqual([
      ['permission_decision', payload],
      ['permission_decision', payload],
    ]);
  });

  it('keeps the legacy custom decision fallback and its return value when transport fails', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const current = request('current');
    act(() => result.current.openPermissionDialog(current));
    vi.mocked(sendBridgeEvent).mockReturnValueOnce(false);
    act(() => { expect(result.current.handlePermissionDecision('shared', {})).toBeUndefined(); });
    expect(result.current.currentPermissionRequest).toBe(current);
    expect(sendBridgeEvent).toHaveBeenCalledWith('permission_decision', JSON.stringify({
      channelId: 'shared', dialogToken: 'current', allow: true, remember: false, rejectMessage: null,
    }));
  });

  it.each([
    ['handlePermissionApprove', 'turn', true],
    ['handlePermissionApproveAlways', 'session', true],
    ['handlePermissionSkip', 'turn', false],
    ['handlePermissionCancel', 'turn', false],
  ] as const)('sends only the requested Codex grant for %s', (action, scope, grant) => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const current = {
      ...request('profile'),
      codexMethod: 'item/permissions/requestApproval',
      codexInteractionKey: 'codex-key',
    };
    act(() => result.current.openPermissionDialog(current));
    act(() => { result.current[action]('shared'); });
    expect(vi.mocked(sendBridgeEvent).mock.calls).toEqual([['codex_interaction_response', JSON.stringify({
      interactionKey: 'codex-key',
      channelId: 'shared',
      dialogToken: 'profile',
      result: { permissions: grant ? current.inputs.requested_permissions : {}, scope },
    })]]);
    expect(result.current.currentPermissionRequest).toBeNull();
  });
});

describe('simultaneous dialog queues', () => {
  it('isolates drafts and retirements when all three dialogs reuse an ID and token', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const first = request('first');
    const second = request('second');
    act(() => {
      for (const item of [first, second, second]) {
        result.current.openPermissionDialog(item);
        result.current.openAskUserQuestionDialog(item);
        result.current.openPlanApprovalDialog(item);
      }
    });
    for (const kind of ['permission', 'askUserQuestion', 'planApproval'] as const) {
      writeDialogDraft(kind, 'shared', { dialogToken: 'first', text: kind });
    }

    act(() => result.current.forceClosePermissionDialog('shared', 'first'));
    expect(result.current.currentPermissionRequest).toBe(second);
    expect(result.current.currentAskUserQuestionRequest).toBe(first);
    expect(result.current.currentPlanApprovalRequest).toBe(first);
    expect(readDialogDraft('permission', 'shared', undefined, 'first')).toBeNull();
    for (const kind of ['askUserQuestion', 'planApproval'] as const) {
      expect(readDialogDraft(kind, 'shared', undefined, 'first')).toEqual({ dialogToken: 'first', text: kind });
    }

    act(() => {
      result.current.forceClosePermissionDialog('shared', 'first');
      result.current.forceCloseAskUserQuestionDialog('shared', 'second');
      result.current.forceCloseAskUserQuestionDialog('shared', 'first');
      result.current.forceClosePlanApprovalDialog('shared', 'first');
    });
    expect(result.current.currentPermissionRequest).toBe(second);
    expect(result.current.currentAskUserQuestionRequest).toBeNull();
    expect(result.current.currentPlanApprovalRequest).toBe(second);
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });

  it('keeps rejected plan and question replies for explicit retry with the original token', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const first = request('first');
    const second = request('second');
    act(() => {
      result.current.openAskUserQuestionDialog(first);
      result.current.openAskUserQuestionDialog(second);
      result.current.openPlanApprovalDialog(first);
      result.current.openPlanApprovalDialog(second);
    });
    const reply = () => [
      result.current.handleAskUserQuestionCancel('shared'),
      result.current.handlePlanApprovalReject('shared', '  revise  '),
    ];
    vi.mocked(sendBridgeEvent).mockReturnValue(false);
    act(() => { expect(reply()).toEqual([false, false]); });
    expect(result.current.currentAskUserQuestionRequest).toBe(first);
    expect(result.current.currentPlanApprovalRequest).toBe(first);

    vi.mocked(sendBridgeEvent).mockReturnValue(true);
    act(() => { expect(reply()).toEqual([undefined, undefined]); });
    expect(result.current.currentAskUserQuestionRequest).toBe(second);
    expect(result.current.currentPlanApprovalRequest).toBe(second);
    const expected = [
      ['ask_user_question_response', JSON.stringify({ requestId: 'shared', dialogToken: 'first', answers: {} })],
      ['plan_approval_response', JSON.stringify({
        requestId: 'shared', dialogToken: 'first', approved: false, targetMode: 'default', message: 'revise',
      })],
    ];
    expect(vi.mocked(sendBridgeEvent).mock.calls).toEqual([...expected, ...expected]);
  });

  it('evicts only the oldest closed token when more than 256 requests have been retired', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    act(() => {
      for (let i = 0; i <= 256; i++) result.current.forceClosePlanApprovalDialog('shared', String(i));
      result.current.openPlanApprovalDialog(request('1'));
      result.current.openPlanApprovalDialog(request('256'));
    });
    expect(result.current.currentPlanApprovalRequest).toBeNull();
    act(() => result.current.openPlanApprovalDialog(request('0')));
    expect(result.current.currentPlanApprovalRequest?.dialogToken).toBe('0');
    expect(sendBridgeEvent).not.toHaveBeenCalled();
  });
});

describe('Codex elicitation', () => {
  it.each([
    ['Allow', 'accept', {}],
    ['Deny', 'decline', null],
    ['unrecognized', 'decline', null],
  ] as const)('does not echo persistence metadata for an empty form choice of %s', (choice, action, content) => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const current = {
      ...request('form'),
      codexMethod: 'mcpServer/elicitation/request',
      codexInteractionKey: 'form-key',
      codexElicitation: { mode: 'form' as const, meta: { persist: 'session' } },
    };
    act(() => result.current.openAskUserQuestionDialog(current));
    act(() => { result.current.handleAskUserQuestionSubmit('shared', { __codex_empty_form__: [choice] }); });
    expect(sendBridgeEvent).toHaveBeenCalledWith('codex_interaction_response', JSON.stringify({
      interactionKey: 'form-key', dialogToken: 'form', result: { action, content },
    }));
  });

  it('opens the Codex URL only on explicit submit, before posting the result', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const url = 'https://example.invalid/approval';
    const current = {
      ...request('url'),
      codexMethod: 'mcpServer/elicitation/request',
      codexInteractionKey: 'url-key',
      codexElicitation: { mode: 'url' as const, url, meta: { approval: 'once' } },
    };
    act(() => result.current.openAskUserQuestionDialog(current));
    expect(openBrowserExternal).not.toHaveBeenCalled();
    act(() => { result.current.handleAskUserQuestionSubmit('shared', {}); });
    expect(openBrowserExternal).toHaveBeenCalledWith(url);
    expect(openBrowserExternal).toHaveBeenCalledBefore(vi.mocked(sendBridgeEvent));
    expect(sendBridgeEvent).toHaveBeenCalledWith('codex_interaction_response', JSON.stringify({
      interactionKey: 'url-key',
      dialogToken: 'url',
      result: { action: 'accept', content: null, _meta: { approval: 'once' } },
    }));
  });
});

describe('dialog ownership', () => {
  it('ignores old answers across all queues when the host reuses an ID', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const first = { ...request('first'), codexInteractionKey: 'A', plan: 'first' };
    const second = { ...request('second'), codexInteractionKey: 'B', plan: 'second' };
    act(() => {
      result.current.openPermissionDialog(first);
      result.current.openAskUserQuestionDialog(first);
      result.current.openPlanApprovalDialog(first);
    });
    const old = result.current;
    act(() => {
      old.openPermissionDialog(second);
      old.openAskUserQuestionDialog(second);
      old.openPlanApprovalDialog(second);
      old.forceClosePermissionDialog('shared', 'first');
      old.forceCloseAskUserQuestionDialog('shared', 'first');
      old.forceClosePlanApprovalDialog('shared', 'first');
    });
    act(() => {
      old.handlePermissionApproveAlways('shared');
      old.handlePermissionDecision('shared', { decision: 'accept' });
      old.handlePermissionCancel('shared');
      old.handleAskUserQuestionSubmit('shared', {});
      old.handleAskUserQuestionCancel('shared');
      old.handlePlanApprovalApprove('shared', 'default');
      old.handlePlanApprovalReject('shared');
    });
    expect(sendBridgeEvent).not.toHaveBeenCalled();
    expect(result.current.currentPermissionRequest).toBe(second);
    expect(result.current.currentAskUserQuestionRequest).toBe(second);
    expect(result.current.currentPlanApprovalRequest).toBe(second);
  });

  it('does not close a replacement opened during bridge delivery', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const second = request('second');
    act(() => { result.current.openPermissionDialog(request('first')); });
    vi.mocked(sendBridgeEvent).mockImplementationOnce(() => {
      result.current.forceClosePermissionDialog('shared', 'first');
      result.current.openPermissionDialog(second);
      return true;
    });
    act(() => { result.current.handlePermissionApprove('shared'); });
    expect(result.current.currentPermissionRequest).toBe(second);
    expect(sendBridgeEvent).toHaveBeenCalledTimes(1);
  });

  it('promotes queued questions and plans after a same-batch close', () => {
    const { result } = renderHook(() => useDialogManagement({ t }));
    const first = { ...request('first'), plan: 'first' };
    const second = { ...request('second'), plan: 'second' };
    act(() => {
      result.current.openAskUserQuestionDialog(first);
      result.current.openAskUserQuestionDialog(second);
      result.current.forceCloseAskUserQuestionDialog('shared', 'first');
      result.current.openPlanApprovalDialog(first);
      result.current.openPlanApprovalDialog(second);
      result.current.forceClosePlanApprovalDialog('shared', 'first');
    });
    expect(result.current.currentAskUserQuestionRequest).toBe(second);
    expect(result.current.currentPlanApprovalRequest).toBe(second);
  });
});
