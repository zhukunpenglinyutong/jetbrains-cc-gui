import { useCallback } from 'react';
import type { TFunction } from 'i18next';
import type { AskUserQuestionRequest } from '../components/AskUserQuestionDialog';
import { normalizeQuestions, withBlankOptionalAnswers } from '../components/AskUserQuestionDialog/answerState';
import type { PermissionRequest } from '../components/PermissionDialog';
import type { PlanApprovalRequest } from '../components/PlanApprovalDialog';
import { openBrowserExternal, sendBridgeEvent } from '../utils/bridge';
import {
  buildCodexPermissionResult,
  buildCodexQuestionCancellation,
  buildCodexQuestionResult,
  type PermissionDecision,
} from './codexDialogResults';
import type { SubmittedCodexAnswer, useCodexDeliveryRecovery } from './useCodexDeliveryRecovery';
import { codexPermissionSupersede } from './codexPermissionReplay';
import type { DialogQueue } from './useDialogQueue';

type DeliveryRecovery = ReturnType<typeof useCodexDeliveryRecovery>;

// A newer Grok question retires every earlier Grok question. The bridge has
// already declined those ACP ids, so their dialogs must answer IPC before
// replacement. Claude, Codex and DSH questions stay queued.
export const grokQuestionReplacement = {
  matches: (request: AskUserQuestionRequest) => request.provider === 'grok',
  decline(request: AskUserQuestionRequest) {
    sendBridgeEvent('ask_user_question_response', JSON.stringify({
      requestId: request.requestId,
      dialogToken: request.dialogToken,
      answers: {},
    }));
  },
};

function sendCodexResult(
  answer: SubmittedCodexAnswer,
  result: Record<string, unknown>,
  remember: DeliveryRecovery['rememberCodexAnswer'],
  finish: () => void,
): false | undefined {
  const payload = JSON.stringify({
    interactionKey: answer.request.codexInteractionKey,
    channelId: answer.kind === 'permission' ? answer.request.channelId : undefined,
    dialogToken: answer.request.dialogToken,
    result,
  });
  if (sendBridgeEvent('codex_interaction_response', payload) === false) return false;
  remember(answer);
  finish();
}

function useCodexForceClose(
  kind: SubmittedCodexAnswer['kind'],
  forceClose: (targetId: string | null, dialogToken?: string, resolvedIdentity?: string) => void,
  forgetCodexAnswers: DeliveryRecovery['forgetCodexAnswers'],
) {
  return useCallback((id?: string | null, dialogToken?: string, resolvedIdentity?: string) => {
    const targetId = id && id.length > 0 ? id : null;
    // The runtime ended these requests. A late delivery failure must not reopen them.
    forgetCodexAnswers((answer) => {
      if (answer.kind !== kind) return false;
      if (resolvedIdentity && answer.kind === 'permission') {
        return codexPermissionSupersede.identityKey(answer.request) === resolvedIdentity;
      }
      const requestId = answer.kind === 'permission' ? answer.request.channelId : answer.request.requestId;
      return (targetId === null || requestId === targetId)
        && (!dialogToken || answer.request.dialogToken === dialogToken);
    });
    forceClose(targetId, dialogToken, resolvedIdentity);
  }, [kind, forceClose, forgetCodexAnswers]);
}

export function usePermissionResponses(
  { currentRequest, finish, forceClose }: DialogQueue<PermissionRequest>,
  { rememberCodexAnswer, forgetCodexAnswers }: DeliveryRecovery,
  t: TFunction,
) {
  const respond = useCallback((channelId: string, decision: PermissionDecision, rejection?: () => string) => {
    const current = currentRequest(channelId);
    if (!current) return false;
    if (current.codexInteractionKey) {
      return sendCodexResult(
        { kind: 'permission', request: current },
        buildCodexPermissionResult(current, decision),
        rememberCodexAnswer,
        finish,
      );
    }
    const payload = JSON.stringify({
      channelId,
      dialogToken: current.dialogToken,
      allow: decision === 'accept' || decision === 'acceptForSession',
      remember: decision === 'acceptForSession',
      rejectMessage: rejection ? rejection() : null,
    });
    if (sendBridgeEvent('permission_decision', payload) === false) return false;
    finish();
  }, [currentRequest, finish, rememberCodexAnswer]);

  const handlePermissionApprove = useCallback((channelId: string) =>
    respond(channelId, 'accept'), [respond]);

  const handlePermissionApproveAlways = useCallback((channelId: string) =>
    respond(channelId, 'acceptForSession'), [respond]);

  const handlePermissionSkip = useCallback((channelId: string) =>
    respond(channelId, 'decline', () => t('permission.userDenied')), [respond, t]);

  const handlePermissionCancel = useCallback((channelId: string) =>
    respond(channelId, 'cancel', () => t('permission.userCancelled', 'Permission request cancelled')), [respond, t]);

  const handlePermissionDecision = useCallback((channelId: string, decision: Record<string, unknown>) => {
    const current = currentRequest(channelId);
    if (!current) return false;
    if (current.codexInteractionKey) {
      return sendCodexResult({ kind: 'permission', request: current }, decision, rememberCodexAnswer, finish);
    }
    // The legacy fallback leaves the request open on failure but returns void.
    handlePermissionApprove(channelId);
  }, [currentRequest, finish, handlePermissionApprove, rememberCodexAnswer]);

  const forceClosePermissionDialog = useCodexForceClose('permission', forceClose, forgetCodexAnswers);
  return {
    handlePermissionApprove,
    handlePermissionApproveAlways,
    handlePermissionSkip,
    handlePermissionCancel,
    handlePermissionDecision,
    forceClosePermissionDialog,
  };
}

export function useQuestionResponses(
  { currentRequest, finish, forceClose }: DialogQueue<AskUserQuestionRequest>,
  { rememberCodexAnswer, forgetCodexAnswers }: DeliveryRecovery,
) {
  const sendAnswers = useCallback((request: AskUserQuestionRequest, answers: Record<string, string | string[]>) => {
    const payload = JSON.stringify({ requestId: request.requestId, dialogToken: request.dialogToken, answers });
    if (sendBridgeEvent('ask_user_question_response', payload) === false) return false;
    finish();
  }, [finish]);

  const handleAskUserQuestionSubmit = useCallback((requestId: string, answers: Record<string, string | string[]>) => {
    const current = currentRequest(requestId);
    if (!current) return false;
    if (current.codexInteractionKey) {
      const elicitation = current.codexElicitation;
      if (current.codexMethod === 'mcpServer/elicitation/request' && elicitation?.mode === 'url' && elicitation.url) {
        // Open the URL only after the user submits the explicit action option.
        // Raw window.open cannot reach the system browser from JCEF.
        openBrowserExternal(elicitation.url);
      }
      return sendCodexResult(
        { kind: 'question', request: current },
        buildCodexQuestionResult(current, answers),
        rememberCodexAnswer,
        finish,
      );
    }
    return sendAnswers(current, withBlankOptionalAnswers(normalizeQuestions(current.questions), answers));
  }, [currentRequest, finish, rememberCodexAnswer, sendAnswers]);

  const handleAskUserQuestionCancel = useCallback((requestId: string) => {
    const current = currentRequest(requestId);
    if (!current) return false;
    if (current.codexInteractionKey) {
      return sendCodexResult(
        { kind: 'question', request: current },
        buildCodexQuestionCancellation(current),
        rememberCodexAnswer,
        finish,
      );
    }
    return sendAnswers(current, {});
  }, [currentRequest, finish, rememberCodexAnswer, sendAnswers]);

  const forceCloseAskUserQuestionDialog = useCodexForceClose('question', forceClose, forgetCodexAnswers);
  return { handleAskUserQuestionSubmit, handleAskUserQuestionCancel, forceCloseAskUserQuestionDialog };
}

export function usePlanResponses({ currentRequest, finish, forceClose }: DialogQueue<PlanApprovalRequest>) {
  const respond = useCallback((requestId: string, approved: boolean, targetMode: string, message?: string) => {
    const current = currentRequest(requestId);
    if (!current) return false;
    const payload = JSON.stringify({
      requestId,
      dialogToken: current.dialogToken,
      approved,
      targetMode,
      message: message?.trim() || undefined,
    });
    if (sendBridgeEvent('plan_approval_response', payload) === false) return false;
    finish();
  }, [currentRequest, finish]);

  const handlePlanApprovalApprove = useCallback((requestId: string, targetMode: string) =>
    respond(requestId, true, targetMode), [respond]);

  const handlePlanApprovalReject = useCallback((requestId: string, message?: string) =>
    respond(requestId, false, 'default', message), [respond]);

  const forceClosePlanApprovalDialog = useCallback((requestId?: string | null, dialogToken?: string) => {
    forceClose(requestId && requestId.length > 0 ? requestId : null, dialogToken);
  }, [forceClose]);

  return { handlePlanApprovalApprove, handlePlanApprovalReject, forceClosePlanApprovalDialog };
}
