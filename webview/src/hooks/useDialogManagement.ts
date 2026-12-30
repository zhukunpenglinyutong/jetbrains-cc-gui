import { useCallback, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import type { PermissionRequest } from '../components/PermissionDialog';
import type { AskUserQuestionRequest } from '../components/AskUserQuestionDialog';
import type { PlanApprovalRequest } from '../components/PlanApprovalDialog';
import type { RewindRequest } from '../components/RewindDialog';
import type { ContextUsageData } from '../components/ContextUsageDialog';
import type { ToastMessage } from '../components/Toast';
import { useCodexDeliveryRecovery, type SubmittedCodexAnswer } from './useCodexDeliveryRecovery';
import { useDialogQueue, useNextDialog } from './useDialogQueue';
import {
  grokQuestionReplacement,
  usePermissionResponses,
  usePlanResponses,
  useQuestionResponses,
} from './useDialogResponses';

export {
  buildCodexElicitationContent,
  buildCodexPermissionApprovalResult,
  buildCodexUserInputAnswers,
} from './codexDialogResults';

interface UseDialogManagementOptions {
  t: TFunction;
  addToast?: (message: string, type?: ToastMessage['type']) => void;
}

interface UseDialogManagementReturn {
  // Permission dialog
  permissionDialogOpen: boolean;
  currentPermissionRequest: PermissionRequest | null;
  openPermissionDialog: (request: PermissionRequest) => void;
  handlePermissionApprove: (channelId: string) => void | boolean;
  handlePermissionApproveAlways: (channelId: string) => void | boolean;
  handlePermissionSkip: (channelId: string) => void | boolean;
  handlePermissionCancel: (channelId: string) => void | boolean;
  handlePermissionDecision: (channelId: string, decision: Record<string, unknown>) => void | boolean;
  forceClosePermissionDialog: (channelId?: string | null, dialogToken?: string) => void;

  // AskUserQuestion dialog
  askUserQuestionDialogOpen: boolean;
  currentAskUserQuestionRequest: AskUserQuestionRequest | null;
  openAskUserQuestionDialog: (request: AskUserQuestionRequest) => void;
  handleAskUserQuestionSubmit: (requestId: string, answers: Record<string, string | string[]>) => void | boolean;
  handleAskUserQuestionCancel: (requestId: string) => void | boolean;
  forceCloseAskUserQuestionDialog: (requestId?: string | null, dialogToken?: string) => void;

  // PlanApproval dialog
  planApprovalDialogOpen: boolean;
  currentPlanApprovalRequest: PlanApprovalRequest | null;
  openPlanApprovalDialog: (request: PlanApprovalRequest) => void;
  handlePlanApprovalApprove: (requestId: string, targetMode: string) => void | boolean;
  handlePlanApprovalReject: (requestId: string, message?: string) => void | boolean;
  forceClosePlanApprovalDialog: (requestId?: string | null, dialogToken?: string) => void;

  // Rewind dialog
  rewindDialogOpen: boolean;
  setRewindDialogOpen: (open: boolean) => void;
  currentRewindRequest: RewindRequest | null;
  setCurrentRewindRequest: (request: RewindRequest | null) => void;
  isRewinding: boolean;
  setIsRewinding: (loading: boolean) => void;

  // Rewind select dialog
  rewindSelectDialogOpen: boolean;
  setRewindSelectDialogOpen: (open: boolean) => void;

  // Context usage dialog
  contextUsageDialogOpen: boolean;
  contextUsageIsLoading: boolean;
  contextUsageData: ContextUsageData | null;
  openContextUsageDialog: (requestId?: string | null, loading?: boolean) => void;
  updateContextUsageData: (requestId: string | null | undefined, data: ContextUsageData) => boolean;
  closeContextUsageDialog: (requestId?: string | null) => boolean;
}

function useContextUsageDialog() {
  // Context usage dialog state
  const [contextUsageDialogOpen, setContextUsageDialogOpen] = useState(false);
  const [contextUsageIsLoading, setContextUsageIsLoading] = useState(false);
  const [contextUsageData, setContextUsageData] = useState<ContextUsageData | null>(null);
  const contextUsageRequestIdRef = useRef<string | null>(null);

  // Context usage dialog handlers
  const isCurrentContextUsageRequest = useCallback((requestId?: string | null) => {
    if (requestId == null || requestId === '') {
      return true;
    }
    return contextUsageRequestIdRef.current === requestId;
  }, []);

  const openContextUsageDialog = useCallback((requestId?: string | null, loading = true) => {
    contextUsageRequestIdRef.current = requestId ?? null;
    setContextUsageData(null);
    setContextUsageIsLoading(loading);
    setContextUsageDialogOpen(true);
  }, []);

  const updateContextUsageData = useCallback((requestId: string | null | undefined, data: ContextUsageData) => {
    if (!isCurrentContextUsageRequest(requestId)) {
      return false;
    }
    setContextUsageIsLoading(false);
    setContextUsageData(data);
    return true;
  }, [isCurrentContextUsageRequest]);

  const closeContextUsageDialog = useCallback((requestId?: string | null) => {
    if (!isCurrentContextUsageRequest(requestId)) {
      return false;
    }
    contextUsageRequestIdRef.current = null;
    setContextUsageDialogOpen(false);
    setContextUsageIsLoading(false);
    setContextUsageData(null);
    return true;
  }, [isCurrentContextUsageRequest]);

  return {
    // Context usage dialog
    contextUsageDialogOpen,
    contextUsageIsLoading,
    contextUsageData,
    openContextUsageDialog,
    updateContextUsageData,
    closeContextUsageDialog,
  };
}

const permissionId = (request: PermissionRequest) => request.channelId;
const questionId = (request: AskUserQuestionRequest) => request.requestId;
const planId = (request: PlanApprovalRequest) => request.requestId;

function earliestDeadline(a?: number, b?: number): number | undefined {
  const validA = typeof a === 'number' && a > 0 ? a : undefined;
  const validB = typeof b === 'number' && b > 0 ? b : undefined;
  if (validA !== undefined && validB !== undefined) return Math.min(validA, validB);
  return validA ?? validB;
}

// Keep a single web card per Codex interaction key + delivery sequence across page reloads,
// preserving the newer dialog token and the earlier deadline in either arrival order.
const codexPermissionSupersede = {
  identityKey: (request: PermissionRequest) =>
    request.codexInteractionKey
      ? `${request.codexInteractionKey}\u0000${request.codexDeliverySequence ?? ''}`
      : null,
  merge: (existing: PermissionRequest, incoming: PermissionRequest): PermissionRequest => {
    const incomingIsOlder = typeof existing.dialogTokenVersion === 'number'
      && typeof incoming.dialogTokenVersion === 'number'
      && incoming.dialogTokenVersion < existing.dialogTokenVersion;
    const chosen = incomingIsOlder ? existing : incoming;
    return {
      ...chosen,
      deadlineMs: earliestDeadline(existing.deadlineMs, incoming.deadlineMs),
    };
  },
};

/** Manage independent permission, question and plan queues alongside rewind and context usage. */
export function useDialogManagement({ t, addToast }: UseDialogManagementOptions): UseDialogManagementReturn {
  const permission = useDialogQueue('permission', permissionId, undefined, codexPermissionSupersede);
  const question = useDialogQueue('askUserQuestion', questionId, grokQuestionReplacement);
  const plan = useDialogQueue('planApproval', planId);

  // Rewind dialog state
  const [rewindDialogOpen, setRewindDialogOpen] = useState(false);
  const [currentRewindRequest, setCurrentRewindRequest] = useState<RewindRequest | null>(null);
  const [isRewinding, setIsRewinding] = useState(false);

  // Rewind select dialog state
  const [rewindSelectDialogOpen, setRewindSelectDialogOpen] = useState(false);

  const contextUsage = useContextUsageDialog();

  // A Codex answer Java could not deliver reopens its dialog (see useCodexDeliveryRecovery).
  const reopenPermission = permission.reopen;
  const reopenQuestion = question.reopen;
  const reopenUndeliveredCodexAnswer = useCallback((answer: SubmittedCodexAnswer) => {
    if (answer.kind === 'permission') reopenPermission(answer.request);
    else reopenQuestion(answer.request);
  }, [reopenPermission, reopenQuestion]);
  const recovery = useCodexDeliveryRecovery({ t, addToast, reopen: reopenUndeliveredCodexAnswer });

  useNextDialog(permission);
  useNextDialog(question);
  useNextDialog(plan);

  const permissionResponses = usePermissionResponses(permission, recovery, t);
  const questionResponses = useQuestionResponses(question, recovery);
  const planResponses = usePlanResponses(plan);

  return {
    permissionDialogOpen: permission.isOpen,
    currentPermissionRequest: permission.current,
    openPermissionDialog: permission.open,
    ...permissionResponses,

    askUserQuestionDialogOpen: question.isOpen,
    currentAskUserQuestionRequest: question.current,
    openAskUserQuestionDialog: question.open,
    ...questionResponses,

    planApprovalDialogOpen: plan.isOpen,
    currentPlanApprovalRequest: plan.current,
    openPlanApprovalDialog: plan.open,
    ...planResponses,

    // Rewind dialog
    rewindDialogOpen,
    setRewindDialogOpen,
    currentRewindRequest,
    setCurrentRewindRequest,
    isRewinding,
    setIsRewinding,

    // Rewind select dialog
    rewindSelectDialogOpen,
    setRewindSelectDialogOpen,

    ...contextUsage,
  };
}
