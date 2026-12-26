import { useCallback, useLayoutEffect, useRef } from 'react';
import { unsupportedCodexAttachment } from '../utils/codexAttachments';
import { selectedCodexSkillInputs } from '../providers/dollarCommandProvider';
import { expandQuoteTokens, restoreQuotes, snapshotQuotes } from '../utils/quoteRegistry';
import type { Attachment, ChatInputBoxProps, ReasoningEffort, QueueMessageMetadata, FileTagInfo, FileTagSpan } from '../types.js';
import type { Dispatch, SetStateAction } from 'react';
import { isCodexEffortIndependentCommand, parseCodexCommand } from '../../../hooks/codexCommandDispatcher';
import { getCodexReasoningCapabilities, isCodexUltraCapabilityUnconfirmed } from '../../../utils/codexReasoningCapabilities';
import { isCodexModelSwitchPending } from '../../../utils/codexModelSwitch';
import { getSessionTransitionPending, getTranscriptIdentity, isTabRecoveryPending } from '../../../utils/sessionTransitionState';
import { REVIEW_OPEN } from '../../../utils/markdownReviewMessage';
import { REVIEW_MESSAGE_MAX_CHARS } from '../../../utils/markdownReviewLimits';
import { hasNativeSideQuestionCommand } from '../providers/slashCommandProvider';
import { getSideQuestionBinding } from '../../../utils/sideQuestionStore';
import { isLocalSideQuestionCommand } from '../../../utils/sideQuestion';
import { FLUSH_RECOVERY_DRAFT, invalidateRecoveryDraft } from '../../../contexts/draftStorage';

interface CompletionLike {
  close: () => void;
}

export interface UseSubmitHandlerOptions {
  getTextContent: (resolveFiles?: boolean, spans?: FileTagSpan[]) => string;
  extractFileTags?: () => FileTagInfo[];
  captureReviewSubmission?: () => { text: string; onSubmitted: () => void; isCurrent?: () => boolean };
  attachments: Attachment[];
  sdkStatusLoading: boolean;
  sdkInstalled: boolean;
  currentProvider: string;
  selectedModel?: string;
  reasoningEffort?: ReasoningEffort;
  clearInput: () => void;
  /** Invalidate text content cache to force fresh DOM read on submit */
  invalidateCache: () => void;
  externalAttachments: Attachment[] | undefined;
  setInternalAttachments: Dispatch<SetStateAction<Attachment[]>>;
  /** Clear the webview's attachment draft from sessionStorage. */
  clearAttachmentsDraft?: () => void;
  /** Pending image reads/comparisons must finish before the draft can be submitted. */
  hasPendingImagePastes?: () => boolean;
  /** Successful submission closes the previous draft's clipboard replay window. */
  invalidateImagePastes?: () => void;
  fileCompletion: CompletionLike;
  commandCompletion: CompletionLike;
  agentCompletion: CompletionLike;
  promptCompletion: CompletionLike;
  dollarCommandCompletion: CompletionLike;
  recordInputHistory: (text: string) => void;
  /** Put cleared text back when the transcript changed before the deferred handoff. */
  restoreText?: (content: string) => void;
  onSubmit?: ChatInputBoxProps['onSubmit'];
  onInstallSdk?: () => void;
  addToast?: (message: string, type: 'info' | 'warning' | 'error' | 'success') => void;
  t: (key: string, options?: Record<string, unknown>) => string;
}

/**
 * useSubmitHandler - Submit logic for the chat input box
 *
 * - Validates SDK state and empty input
 * - Records input history
 * - Clears input/attachments for responsiveness
 * - Defers onSubmit to allow UI update
 */
export function useSubmitHandler({
  getTextContent,
  extractFileTags,
  captureReviewSubmission,
  attachments,
  sdkStatusLoading,
  sdkInstalled,
  currentProvider,
  selectedModel = '',
  reasoningEffort = 'high',
  clearInput,
  invalidateCache,
  externalAttachments,
  setInternalAttachments,
  clearAttachmentsDraft,
  hasPendingImagePastes,
  invalidateImagePastes,
  fileCompletion,
  commandCompletion,
  agentCompletion,
  promptCompletion,
  dollarCommandCompletion,
  recordInputHistory,
  restoreText,
  onSubmit,
  onInstallSdk,
  addToast,
  t,
}: UseSubmitHandlerOptions) {
  // The send is deferred. Block a second press until the first handoff fires.
  const submittingRef = useRef(false);
  // A turn may start between the keypress and the delayed handoff.
  const latestSubmit = useRef(onSubmit);
  useLayoutEffect(() => { latestSubmit.current = onSubmit; }, [onSubmit]);

  return useCallback(() => {
    // Preserve text, file references and attachments while the tab's provider is provisional.
    if (isTabRecoveryPending()) return;
    // Force fresh DOM read to avoid stale cache (e.g., after paste)
    invalidateCache();
    const spans: FileTagSpan[] = [];
    const rawInput = getTextContent(false, spans);
    if (currentProvider === 'codex' && isCodexModelSwitchPending() && parseCodexCommand(rawInput.trim())?.kind !== 'new') {
      window.dispatchEvent(new Event('session-suppliers-refresh'));
      addToast?.(t('settings.pluginModels.supplierSyncing'), 'info');
      return;
    }
    // A slash command must stay at the head of the message to reach the CLI; drafts wait for the next message.
    // Zero-width marks are invisible to the slash menu; names may be non-ASCII (/审查); a path has a second '/'.
    const isSlashCommand = /^\/[^\s/]+(?:\s|$)/.test(rawInput.replace(/[\u200B-\u200D\uFEFF]/g, '').trimStart());
    const reviewSubmission = isSlashCommand ? undefined : captureReviewSubmission?.();
    const reviews = reviewSubmission?.text ?? '';
    // Review handoffs freeze quote text before the deferred clear; ordinary messages keep
    // the chip tokens so a queued message restores its chips when edited.
    const taggedInput = currentProvider === 'claude' ? getTextContent(true) : rawInput;
    const input = reviews ? expandQuoteTokens(taggedInput) : taggedInput;
    const content = reviews ? [reviews, input.trim() ? input : ''].filter(Boolean).join('\n\n') : input;
    const cleanContent = content.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();

    const command = currentProvider === 'codex' ? parseCodexCommand(cleanContent) : null;
    // Native controls have their own backend capability/access gate. Waiting
    // for SDK discovery here can swallow /compact during a provider switch.
    const isCodexControl = ['compact', 'review', 'diff', 'approvals'].includes(command?.kind ?? '');

    // CLI providers are already known-installed. The global npm SDK query can
    // still be in flight; waiting on it only toasts "Checking SDK status...".
    if (!isCodexControl && sdkStatusLoading && !sdkInstalled) {
      addToast?.(t('chat.sdkStatusLoading'), 'info');
      return;
    }

    if (!isCodexControl && !sdkInstalled) {
      addToast?.(
        t('chat.sdkNotInstalled', {
          provider: currentProvider === 'codex' ? 'Codex' : 'Claude Code',
        }) +
          ' ' +
          t('chat.goInstallSdk'),
        'warning'
      );
      onInstallSdk?.();
      return;
    }

    // Preserve the whole draft instead of sending a partial attachment list and refilling it later.
    if (hasPendingImagePastes?.()) {
      addToast?.(t('chat.pasteImagePreparing'), 'info');
      return;
    }

    if (!cleanContent && attachments.length === 0) return;
    // A session swap is not accepted until Java has stopped/released the old
    // session. Keep the draft intact during that decision.
    if (getSessionTransitionPending()) return;

    const sideQuestion = isLocalSideQuestionCommand(cleanContent);
    if (sideQuestion && currentProvider !== 'claude' && !hasNativeSideQuestionCommand()) {
      addToast?.(t('chat.commandProviderOnly', { command: '/btw', provider: 'Claude' }), 'warning');
      return;
    }
    const isClaudeSideQuestion = currentProvider === 'claude' && sideQuestion;
    // /btw answers are text-only. Warn before the draft is cleared so an
    // attached screenshot is preserved instead of silently disappearing.
    if (isClaudeSideQuestion && attachments.length > 0) {
      addToast?.(t('chat.sideQuestionAttachmentsUnsupported', {
        defaultValue: '/btw side questions only support text. Remove the attachment to ask a side question.',
      }), 'warning');
      return;
    }

    const binding = isClaudeSideQuestion ? getSideQuestionBinding() : null;
    if (isClaudeSideQuestion && !binding) {
      addToast?.(t('sideQuestion.waitForSession'), 'info');
      window.dispatchEvent(new Event('session-suppliers-refresh'));
      return;
    }

    if (!onSubmit) return;
    // An edited queue row already contains the review envelope, without a live card.
    if ((reviews && content.length > REVIEW_MESSAGE_MAX_CHARS)
      || (!reviews && content.startsWith(REVIEW_OPEN) && expandQuoteTokens(content).length > REVIEW_MESSAGE_MAX_CHARS)) {
      addToast?.(t('markdownReview.tooLarge'), 'warning');
      return;
    }

    if (currentProvider === 'codex' && !isCodexEffortIndependentCommand(command)
        && isCodexUltraCapabilityUnconfirmed(selectedModel, reasoningEffort)) {
      addToast?.(t(getCodexReasoningCapabilities().status === 'unavailable'
        ? 'chat.codexUltraCapabilitiesUnavailable' : 'chat.codexUltraCapabilitiesLoading', {
        defaultValue: getCodexReasoningCapabilities().status === 'unavailable'
          ? 'Could not verify Ultra availability. Retry loading models or choose another effort.'
          : 'Checking Ultra availability. Try sending again when model loading finishes.',
      }), 'info');
      return;
    }

    const unsupported = currentProvider === 'codex' && unsupportedCodexAttachment(attachments);
    if (unsupported) {
      addToast?.(t('chat.codexImageRequired', { file: unsupported.fileName }), 'warning');
      return;
    }

    // Close completions
    fileCompletion.close();
    commandCompletion.close();
    agentCompletion.close();
    promptCompletion.close();
    dollarCommandCompletion.close();

    // Review history outlives the in-memory quote registry.
    if (!isClaudeSideQuestion && (!reviews || input.trim())) recordInputHistory(reviews ? expandQuoteTokens(rawInput) : rawInput);

    const tags = extractFileTags?.() ?? [];
    const references = Object.fromEntries(tags.map(tag => [tag.displayPath, tag.absolutePath]));
    const resolved = currentProvider === 'claude' && taggedInput !== rawInput;
    const quotes = snapshotQuotes(rawInput);
    const prefix = reviews && input.trim() ? reviews + '\n\n' : '';
    const preserveSpans = currentProvider === 'claude' || currentProvider === 'codex';
    const keepDraft = resolved || (preserveSpans && reviews.startsWith(REVIEW_OPEN) && !!quotes);
    const metadata: QueueMessageMetadata = {
      quotes: reviews && !keepDraft ? undefined : quotes,
      fileReferences: resolved ? {} : references,
      ...(currentProvider === 'codex' ? {
        skills: selectedCodexSkillInputs(content),
        fileTags: (spans.length ? spans : tags).map(({ displayPath, absolutePath }) => ({ displayPath, absolutePath })),
      } : {}),
      ...(keepDraft ? { draftContent: prefix + rawInput } : {}),
      ...(preserveSpans && spans.length ? {
        draftFileSpans: spans.map(span => ({ ...span, offset: span.offset + prefix.length })),
      } : {}),
    };
    const attachmentsToSend = attachments.length > 0 ? [...attachments] : undefined;

    invalidateImagePastes?.();

    const clearSubmittedDraft = () => {
      clearInput();
      if (externalAttachments === undefined) {
        setInternalAttachments([]);
        // Clear persisted images immediately so a remount cannot restore a submitted draft.
        clearAttachmentsDraft?.();
      }
    };

    // Defer clearing only for a review submission: the target check below must
    // pass first, or a session switch would swallow the typed input and draft.
    if (submittingRef.current) return;
    submittingRef.current = true;
    invalidateRecoveryDraft();
    const transcript = getTranscriptIdentity();
    if (!reviews) clearSubmittedDraft();

    // The delayed send can outlive this editor. Protect it even if the user switches views.
    const guardRecovery = (event: Event) => event.preventDefault();
    window.addEventListener(FLUSH_RECOVERY_DRAFT, guardRecovery);
    setTimeout(() => {
      window.removeEventListener(FLUSH_RECOVERY_DRAFT, guardRecovery);
      submittingRef.current = false;
      // A matching clear retires this send along with the old queue; only its text
      // returns to the input. If cleanup is still pending, keep it with the old queue.
      if (getTranscriptIdentity() !== transcript
        || (isClaudeSideQuestion && (getSessionTransitionPending() || getSideQuestionBinding() !== binding))) {
        if (!reviews) {
          restoreQuotes(quotes);
          restoreText?.(rawInput);
        }
        return;
      }
      if (reviews && reviewSubmission?.isCurrent && !reviewSubmission.isCurrent()) return;
      const submit = latestSubmit.current ?? onSubmit;
      if (getSessionTransitionPending()) {
        if (!reviews) submit(content, attachmentsToSend, metadata, 'outgoing');
        return;
      }
      if (metadata.draftContent || metadata.quotes || metadata.fileTags?.length
          || (currentProvider === 'codex' && content.includes('$')) || Object.keys(metadata.fileReferences ?? {}).length) {
        submit(content, attachmentsToSend, metadata);
      } else {
        submit(content, attachmentsToSend);
      }
      reviewSubmission?.onSubmitted();
      if (reviews) clearSubmittedDraft();
    }, 10);
  }, [
    getTextContent,
  extractFileTags,
    captureReviewSubmission,
    invalidateCache,
    attachments,
    sdkStatusLoading,
    sdkInstalled,
    currentProvider,
    selectedModel,
    reasoningEffort,
    clearInput,
    externalAttachments,
    setInternalAttachments,
    clearAttachmentsDraft,
    hasPendingImagePastes,
    invalidateImagePastes,
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    recordInputHistory,
    restoreText,
    onSubmit,
    onInstallSdk,
    addToast,
    t,
  ]);
}
