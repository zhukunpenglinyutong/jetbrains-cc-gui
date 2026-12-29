import { useCallback } from 'react';
import { hasNativeSideQuestionCommand } from '../../components/ChatInputBox/providers/slashCommandProvider';
import { apply1MContextSuffix, type Attachment, type QueueMessageMetadata } from '../../components/ChatInputBox/types';
import { expandQuoteTokens } from '../../components/ChatInputBox/utils/quoteRegistry';
import type { ClaudeMessage } from '../../types';
import { sendBridgeEvent } from '../../utils/bridge';
import { getCodexReasoningCapabilities } from '../../utils/codexReasoningCapabilities';
import { getCodexSupplierSwitchPending } from '../../utils/codexSupplierSwitch';
import { getSessionTransitionPending, isTabRecoveryPending } from '../../utils/sessionTransitionState';
import { parseSideQuestionCommand, submitSideQuestion } from '../../utils/sideQuestion';
import { isCodexEffortIndependentCommand, parseCodexCommand, type CodexCommand } from '../codexCommandDispatcher';
import type { MessageDispatchResult } from '../useMessageQueue';
import type { UseMessageSenderOptions } from '../useMessageSender';
import { createMessageRequestId, notifyBridgeUnavailable, type SenderNotifications } from './bridge';
import type { useExecuteMessage } from './turn';

/**
 * Command sets for local handling (shared with App.tsx to avoid duplication)
 */
export const NEW_SESSION_COMMANDS = new Set(['/new', '/clear', '/reset']);
export const RESUME_COMMANDS = new Set(['/resume', '/continue']);
export const PLAN_COMMANDS = new Set(['/plan']);
export const CONTEXT_COMMANDS = new Set(['/context']);
export const CODEX_COMPACT_COMMANDS = new Set(['/compact']);
export const CODEX_REVIEW_COMMANDS = new Set(['/review']);

// Hoisted regex to avoid creating new RegExp on every call
const WHITESPACE_REGEX = /\s+/;

/** Whether `/context` is answered by the plugin itself. OMP has a `/context` of its own. */
export function isLocalContextCommand(text: string, provider: string): boolean {
  if (provider === 'omp' || !text.startsWith('/')) return false;
  return CONTEXT_COMMANDS.has(text.split(WHITESPACE_REGEX)[0].toLowerCase());
}

function handleCodexControlCommand(parsed: CodexCommand, {
  addToast, t, setSettingsInitialTab, setCurrentView, startCodexCompaction, startReview, selectedModel, reasoningEffort,
}: SenderNotifications & Pick<UseMessageSenderOptions,
  'setSettingsInitialTab' | 'setCurrentView' | 'startCodexCompaction' | 'selectedModel' | 'reasoningEffort'
> & { startReview: () => MessageDispatchResult }): MessageDispatchResult | null {
  if (parsed.kind === 'compact' || parsed.kind === 'review') {
    if (parsed.hasArguments) {
      addToast(parsed.kind === 'compact'
        ? t('chat.codexCompactUsage', { defaultValue: 'Use /compact without arguments' })
        : t('chat.codexReviewUsage', { defaultValue: 'Use /review without arguments' }), 'info');
      return 'handled';
    }
    // Java reads the session effort directly. Even after discovery settles,
    // wait for the picker to reconcile an unsupported restored Ultra choice.
    const capabilities = getCodexReasoningCapabilities();
    if (reasoningEffort === 'ultra' && !capabilities.effortsByModel.get(selectedModel)?.includes('ultra')) {
      addToast(t(capabilities.status === 'loading'
        ? 'chat.codexUltraCapabilitiesLoading' : 'chat.codexUltraCapabilitiesUnavailable'), 'info');
      return 'blocked';
    }
    if (parsed.kind === 'review') return startReview();
    return startCodexCompaction() ? 'started' : 'blocked';
  }
  if (parsed.kind === 'diff') {
    if (parsed.hasArguments) {
      addToast(t('chat.codexDiffUsage', { defaultValue: 'Use /diff without arguments' }), 'info');
      return 'handled';
    }
    if (!sendBridgeEvent('codex_read_workspace_diff', JSON.stringify({}))) {
      notifyBridgeUnavailable({ addToast, t });
      return 'refused';
    }
    return 'handled';
  }
  if (parsed.kind === 'approvals') {
    if (parsed.hasArguments) {
      addToast(t('chat.codexApprovalsUsage', { defaultValue: 'Use /approvals without arguments' }), 'info');
      return 'handled';
    }
    setSettingsInitialTab('permissions');
    setCurrentView('settings');
    return 'handled';
  }
  return null;
}

type CommandModel = SenderNotifications & Pick<UseMessageSenderOptions,
  'currentProvider' | 'selectedModel' | 'longContextEnabled'
>;

/**
 * Check for context usage command (/context)
 * Opens the plugin's context window dialog for Claude. OMP has a /context of
 * its own, so there the command is sent on like any other.
 */
function handleContextCommand(text: string, {
  currentProvider, selectedModel, longContextEnabled, addToast, t, openContextUsageDialog, closeContextUsageDialog,
}: CommandModel & Pick<UseMessageSenderOptions, 'openContextUsageDialog' | 'closeContextUsageDialog'>) {
  const command = text.split(WHITESPACE_REGEX)[0].toLowerCase();
  if (currentProvider !== 'claude') {
    addToast(t('chat.commandProviderOnly', {
      command,
      provider: 'Claude',
      defaultValue: `${command} is only available for Claude provider`,
    }), 'warning');
    return;
  }

  const requestId = createMessageRequestId();

  // Open dialog with loading state immediately
  openContextUsageDialog(requestId, true);

  // Send bridge event to fetch context usage with current model
  // Apply [1m] suffix if long context is enabled so the SDK creates
  // a runtime with the correct context window limit.
  const sent = sendBridgeEvent('get_context_usage', JSON.stringify({
    model: apply1MContextSuffix(selectedModel, longContextEnabled ?? false),
    requestId,
  }));

  if (!sent) {
    closeContextUsageDialog(requestId);
    notifyBridgeUnavailable({ addToast, t });
  }
}

/**
 * Check for side question command (/btw)
 * Opens the floating side-question panel without touching the main
 * conversation transcript or loading state.
 */
function handleSideQuestion(text: string, attachments: Attachment[] | undefined, {
  currentProvider, selectedModel, longContextEnabled, addToast, t,
}: CommandModel): boolean {
  // Expand inline quote chips before parsing: the side-question payload is
  // plain text, so a quote token would otherwise leave only its id behind.
  const parsed = parseSideQuestionCommand(
    expandQuoteTokens(text).replace(/[\u200B-\u200D\uFEFF]/g, '').trim(),
  );
  if (!parsed) return false;
  if (currentProvider !== 'claude') {
    if (hasNativeSideQuestionCommand()) return false;
    addToast(t('chat.commandProviderOnly', {
      command: '/btw',
      provider: 'Claude',
      defaultValue: '/btw is only available for Claude provider',
    }), 'warning');
    return true;
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    addToast(t('chat.sideQuestionAttachmentsUnsupported', {
      defaultValue: '/btw side questions only support text. Remove the attachment to ask a side question.',
    }), 'warning');
    return true;
  }
  if (!parsed.question) {
    addToast(t('chat.sideQuestionUsage', { defaultValue: 'Usage: /btw <your question>' }), 'info');
    return true;
  }
  const sent = submitSideQuestion(
    parsed.question,
    apply1MContextSuffix(selectedModel, longContextEnabled ?? false),
  );
  if (!sent) notifyBridgeUnavailable({ addToast, t });
  return true;
}

function showUnimplementedCommand(text: string, command: string, {
  t, setMessages,
}: Pick<UseMessageSenderOptions, 't' | 'setMessages'>) {
  const userMessage: ClaudeMessage = {
    type: 'user',
    content: text,
    timestamp: new Date().toISOString(),
  };
  const assistantMessage: ClaudeMessage = {
    type: 'assistant',
    content: t('chat.commandNotImplemented', { command }),
    timestamp: new Date().toISOString(),
  };
  window.__resetActiveInterTurnId?.();
  setMessages((prev) => [...prev, userMessage, assistantMessage]);
}

/** Resolve local commands before handing a single model turn to executeMessage. */
export function useMessageSubmit({
  tabRecoveryApplied, currentProvider, selectedModel, reasoningEffort, longContextEnabled,
  addToast, t, setMessages, setCurrentView, setSettingsInitialTab,
  forceCreateNewSession, handleModeSelect, startCodexCompaction, openContextUsageDialog, closeContextUsageDialog,
}: UseMessageSenderOptions, executeMessage: ReturnType<typeof useExecuteMessage>, startReview: () => MessageDispatchResult) {
  return useCallback((
    content: string,
    attachments?: Attachment[],
    fileReferences?: Record<string, string>,
    metadata?: QueueMessageMetadata,
  ): MessageDispatchResult => {
    // Native commands such as /review bypass executeMessage, so guard their
    // dispatch too while Java is deciding whether a session swap can commit.
    if (isTabRecoveryPending(tabRecoveryApplied) || getSessionTransitionPending()) return 'blocked';
    const text = content.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!text && !hasAttachments) return 'handled';

    const parsed = parseCodexCommand(text);
    if (currentProvider === 'codex' && getCodexSupplierSwitchPending() && !isCodexEffortIndependentCommand(parsed)) {
      addToast(t('chat.codexSupplierSwitchPending'), 'info');
      return 'refused';
    }
    if (parsed?.kind === 'new') {
      forceCreateNewSession();
      return 'handled';
    }
    if (parsed?.kind === 'resume') {
      setCurrentView('history');
      return 'handled';
    }

    // Claude always switches mode locally. Codex also sends a nonempty body exactly once.
    if (parsed?.kind === 'plan' && (currentProvider === 'claude' || currentProvider === 'codex')) {
      if (currentProvider === 'codex' && parsed.body) {
        if (!handleModeSelect) return 'blocked';
        handleModeSelect('plan');
        return executeMessage(parsed.body, attachments, fileReferences, 'plan', metadata);
      }
      if (handleModeSelect) {
        handleModeSelect('plan');
        addToast(t('chat.planModeEnabled', { defaultValue: 'Plan mode enabled' }), 'info');
      }
      return 'handled';
    }

    if (currentProvider === 'codex' && parsed) {
      if (parsed.kind === 'init') {
        const initPrompt = 'Inspect this repository and create or update AGENTS.md with concise instructions for working in it.'
          + (parsed.body ? `\n\nAdditional instructions: ${parsed.body}` : '');
        return executeMessage(initPrompt, attachments, fileReferences, undefined, metadata);
      }
      const controlResult = handleCodexControlCommand(parsed, {
        addToast, t, setSettingsInitialTab, setCurrentView, startCodexCompaction, startReview, selectedModel, reasoningEffort,
      });
      if (controlResult) return controlResult;
    }

    const model = { currentProvider, selectedModel, longContextEnabled, addToast, t };
    if (isLocalContextCommand(text, currentProvider)) {
      handleContextCommand(text, { ...model, openContextUsageDialog, closeContextUsageDialog });
      return 'handled';
    }
    if (handleSideQuestion(text, attachments, model)) return 'handled';

    // OMP implements /plugins itself.
    if (currentProvider !== 'omp' && (parsed?.command === '/plugin' || parsed?.command === '/plugins')) {
      showUnimplementedCommand(text, parsed.command, { t, setMessages });
      return 'handled';
    }
    return executeMessage(content, attachments, fileReferences, undefined, metadata);
  }, [
    tabRecoveryApplied, currentProvider, selectedModel, longContextEnabled, addToast, t,
    setMessages, setCurrentView, setSettingsInitialTab, forceCreateNewSession, handleModeSelect,
    startCodexCompaction, startReview, reasoningEffort, openContextUsageDialog, closeContextUsageDialog, executeMessage,
  ]);
}
