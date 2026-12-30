import { useCallback, useEffect, useRef } from 'react';
import type { TFunction } from 'i18next';
import type { PermissionRequest } from '../components/PermissionDialog';
import type { AskUserQuestionRequest } from '../components/AskUserQuestionDialog';
import type { ToastMessage } from '../components/Toast';
import { codexPermissionSupersede } from './codexPermissionReplay';

const SUBMITTED_ANSWER_LIMIT = 64;

export type SubmittedCodexAnswer =
  | { kind: 'permission'; request: PermissionRequest }
  | { kind: 'question'; request: AskUserQuestionRequest };

interface PendingSubmission {
  answer: SubmittedCodexAnswer;
  replay?: { request: PermissionRequest; onAccepted?: () => void };
  awaitingReplay?: boolean;
}

function expired(request: { deadlineMs?: number }): boolean {
  const { deadlineMs } = request;
  return typeof deadlineMs === 'number' && deadlineMs > 0 && deadlineMs <= Date.now();
}

interface UseCodexDeliveryRecoveryOptions {
  t: TFunction;
  addToast?: (message: string, type?: ToastMessage['type']) => void;
  reopen: (answer: SubmittedCodexAnswer, onAccepted?: () => void) => void;
}

interface DeliveryAcknowledgement {
  interactionKey: string;
  dialogToken?: string;
  code?: string;
  error: string | null;
  /** The runtime retired an answer it could not confirm; its close event arrives first. */
  retiredUnconfirmed: boolean;
  retryable: boolean;
  /** Java gave up waiting for the daemon; the answer may still take effect. */
  unconfirmed: boolean;
}

function readAcknowledgement(detail: unknown): DeliveryAcknowledgement | null {
  try {
    const ack = typeof detail === 'string' ? JSON.parse(detail) : detail;
    if (!ack || typeof ack !== 'object' || typeof ack.interactionKey !== 'string') return null;
    return {
      interactionKey: ack.interactionKey,
      dialogToken: typeof ack.dialogToken === 'string' ? ack.dialogToken : undefined,
      code: typeof ack.code === 'string' ? ack.code : undefined,
      error: typeof ack.error === 'string' && ack.error ? ack.error : null,
      retiredUnconfirmed: ack.code === 'DELIVERY_UNCONFIRMED',
      retryable: ack.retryable !== false,
      unconfirmed: ack.deliveryUnconfirmed === true,
    };
  } catch {
    return null;
  }
}

/**
 * Brings a Codex dialog back when its answer never reached the native runtime.
 *
 * A normal transport failure allows one retry. Unconfirmed answers may
 * still land, so never repeat them. Discard retired or expired requests.
 * STALE_DIALOG_TOKEN means Java rejected the token before dispatch. Wait for
 * its replacement, which can arrive before or after the rejection. This
 * replacement does not use up the transport retry.
 */
export function useCodexDeliveryRecovery({ t, addToast, reopen }: UseCodexDeliveryRecoveryOptions) {
  const submittedRef = useRef(new Map<string, PendingSubmission>());
  const reopenedRef = useRef(new Set<string>());
  const optionsRef = useRef({ t, addToast, reopen });
  useEffect(() => {
    optionsRef.current = { t, addToast, reopen };
  }, [t, addToast, reopen]);

  useEffect(() => {
    const handleAcknowledgement = (event: Event) => {
      const ack = readAcknowledgement((event as CustomEvent).detail);
      if (!ack) return;
      const pending = submittedRef.current.get(ack.interactionKey);
      if (!pending) {
        // Nothing can be reopened, but the user must still learn the answer may not have arrived.
        if (ack.error !== null && ack.retiredUnconfirmed) {
          const { t: translate, addToast: notify } = optionsRef.current;
          notify?.(translate('permission.codexDeliveryUnconfirmed', { error: ack.error }), 'error');
        }
        return;
      }
      const { answer, replay } = pending;
      if (pending.awaitingReplay || (ack.dialogToken && ack.dialogToken !== answer.request.dialogToken)) return;
      submittedRef.current.delete(ack.interactionKey);
      // A file changed during review. Java already declined it and notified the user.
      if (ack.error === null || ack.code === 'FILE_REVIEW_DECLINED') return;

      const canReopen = !expired(replay?.request ?? answer.request) && !ack.unconfirmed && !ack.retiredUnconfirmed;
      const rotated = canReopen && ack.code === 'STALE_DIALOG_TOKEN' && answer.kind === 'permission';
      const retryKey = answer.kind === 'permission'
        ? codexPermissionSupersede.identityKey(answer.request) ?? ack.interactionKey : ack.interactionKey;
      const canRetry = canReopen && ack.retryable && !reopenedRef.current.has(retryKey);
      const { t: translate, addToast: notify, reopen: reopenDialog } = optionsRef.current;
      const messageKey = rotated || canRetry ? 'permission.codexDeliveryRetry'
        : ack.unconfirmed || ack.retiredUnconfirmed ? 'permission.codexDeliveryUnconfirmed'
          : 'permission.codexDeliveryFailed';
      notify?.(translate(messageKey, { error: ack.error }), 'error');
      if (!rotated && !canRetry) return;
      if (!rotated) {
        const retries = reopenedRef.current;
        retries.add(retryKey);
        if (retries.size > SUBMITTED_ANSWER_LIMIT) retries.delete(retries.values().next().value!);
      }
      if (replay) {
        reopenDialog({ kind: 'permission', request: replay.request }, replay.onAccepted);
      } else if (rotated) {
        pending.awaitingReplay = true;
        submittedRef.current.set(ack.interactionKey, pending);
      } else {
        reopenDialog(answer);
      }
    };
    window.addEventListener('codex-interaction-response', handleAcknowledgement);
    return () => window.removeEventListener('codex-interaction-response', handleAcknowledgement);
  }, []);

  const rememberCodexAnswer = useCallback((answer: SubmittedCodexAnswer) => {
    const key = answer.request.codexInteractionKey;
    if (!key) return;
    const submitted = submittedRef.current;
    submitted.delete(key);
    submitted.set(key, { answer });
    if (submitted.size > SUBMITTED_ANSWER_LIMIT) {
      submitted.delete(submitted.keys().next().value!);
    }
  }, []);

  // A submitted choice may already have taken effect. Do not show or
  // acknowledge another copy until the bridge explicitly rejects the choice.
  const deferPermissionReplay = useCallback((request: PermissionRequest, onAccepted?: () => void) => {
    const key = request.codexInteractionKey;
    if (!key) return false;
    const pending = submittedRef.current.get(key);
    if (!pending || pending.answer.kind !== 'permission'
        || pending.answer.request.codexDeliverySequence !== request.codexDeliverySequence) return false;

    const latest = pending.replay?.request ?? pending.answer.request;
    if (!request.dialogToken || typeof request.dialogTokenVersion !== 'number') return true;
    const replacement = codexPermissionSupersede.merge(latest, request);
    if (latest.dialogToken === replacement.dialogToken) {
      // Even a delayed copy can carry the earlier deadline.
      if (pending.replay) pending.replay.request = replacement;
      else pending.answer.request = replacement;
    } else if (pending.awaitingReplay) {
      submittedRef.current.delete(key);
      if (!expired(replacement)) {
        optionsRef.current.reopen({ kind: 'permission', request: replacement }, onAccepted);
      }
    } else {
      pending.replay = { request: replacement, onAccepted };
    }
    return true;
  }, []);

  const forgetCodexAnswers = useCallback((matches: (answer: SubmittedCodexAnswer) => boolean) => {
    for (const [key, { answer, replay }] of submittedRef.current) {
      if (matches(answer) || (replay && matches({ kind: 'permission', request: replay.request }))) {
        submittedRef.current.delete(key);
      }
    }
  }, []);

  return { rememberCodexAnswer, forgetCodexAnswers, deferPermissionReplay };
}
