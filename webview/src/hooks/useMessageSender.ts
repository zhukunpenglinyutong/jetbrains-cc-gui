import { useCallback, useMemo, useSyncExternalStore, type RefObject } from 'react';
import type { MessageDispatchResult, QueuedMessage } from './useMessageQueue';
import { hasNativeSideQuestionCommand } from '../components/ChatInputBox/providers/slashCommandProvider';
import { getSessionTransitionPending } from '../utils/sessionTransitionState';
import { selectedCodexSkillInputs } from '../components/ChatInputBox/providers/dollarCommandProvider';
import type { TFunction } from 'i18next';
import { sendBridgeEvent } from '../utils/bridge';
import {
  parseSideQuestionCommand,
  submitSideQuestion,
} from '../utils/sideQuestion';
import { clearPendingStreamStart, markPendingStreamStart } from '../utils/streamLifecycle';
import type { ClaudeContentBlock, ClaudeMessage } from '../types';
import {
  OMP_APPROVAL_DEFAULT,
  apply1MContextSuffix,
} from '../components/ChatInputBox/types';
import { claudeEffortSupport, getAvailableReasoningLevels, resolveCurrentReasoningLevel } from '../components/ChatInputBox/reasoningUtils';
import type { Attachment, ChatInputBoxHandle, OmpApprovalMode, PermissionMode, ReasoningEffort, SelectedAgent, CodexFastMode } from '../components/ChatInputBox/types';
import { normalizeAbsoluteFilePath } from '../components/ChatInputBox/utils/fileReferences';
import { expandQuoteTokens, restoreQuotes } from '../components/ChatInputBox/utils/quoteRegistry';
import { encodeReviewMessage, parseReviewMessage } from '../utils/markdownReviewMessage';
import type { ViewMode } from './useModelProviderState';
import { codexRequiresManualFileReview } from './modelProviderStateHelpers';
import { parseCodexCommand } from './codexCommandDispatcher';
import {
  codexModelReasoningEfforts,
  getCodexReasoningCapabilities,
  isCodexUltraCapabilityUnconfirmed,
  subscribeCodexReasoningCapabilities,
} from '../utils/codexReasoningCapabilities';
import { getClaudeModelMappingPending, subscribeClaudeModelMappingPending } from '../utils/claudeModelMapping';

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

// Claude receives file references in the prompt itself. Resolve only tagged
// paths, before expanding quotes, so quoted source and review metadata stay intact.
function messageText(content: string, references?: Record<string, string>): string {
  const review = parseReviewMessage(content);
  let input = review ? review.userText : content;
  if (references && input.includes('@')) {
    const paths = Object.keys(references).sort((a, b) => b.length - a.length);
    const parts: string[] = [];
    let cursor = 0;
    for (let at = input.indexOf('@'); at !== -1; at = input.indexOf('@', at + 1)) {
      if (at > 0 && /[a-zA-Z0-9._%+\-]/.test(input[at - 1])) continue;
      const display = paths.find(path => path && input.startsWith(path, at + 1)
        && (at + 1 + path.length === input.length || /\s/.test(input[at + 1 + path.length])));
      if (!display) continue;
      const absolute = normalizeAbsoluteFilePath(references[display]);
      if (absolute && !normalizeAbsoluteFilePath(display)) {
        const lines = display.match(/#L\d+(?:-L?\d+)?$/)?.[0] ?? '';
        parts.push(input.slice(cursor, at + 1), absolute);
        if (lines && !absolute.endsWith(lines)) parts.push(lines);
        cursor = at + 1 + display.length;
      }
      at += display.length;
    }
    if (cursor) input = parts.join('') + input.slice(cursor);
  }
  const expanded = expandQuoteTokens(input);
  return review ? encodeReviewMessage(review.batches, expanded) : expanded.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

/** Whether `/context` is answered by the plugin itself. OMP has a `/context` of its own. */
export function isLocalContextCommand(text: string, provider: string): boolean {
  if (provider === 'omp' || !text.startsWith('/')) return false;
  return CONTEXT_COMMANDS.has(text.split(WHITESPACE_REGEX)[0].toLowerCase());
}

function createContextUsageRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `context-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function effortPayload(provider: string, model: string, effort: ReasoningEffort | undefined) {
  // Gemini encodes the tier in the model slug. Claude omission inherits the
  // session preference, so an explicit per-turn disable must survive the bridge.
  if (provider === 'gemini') return {};
  if (provider === 'claude') {
    const support = claudeEffortSupport(model);
    if (support === 'disabled') return { reasoningEffort: 'disabled' };
    if (support === 'unknown') return {};
  }
  return { reasoningEffort: effort };
}

/**
 * Identity a steer is dispatched under (contract 2.1). The steerId is the
 * webview-generated attempt id that every layer must echo back unchanged.
 */
export interface SteerMessageOptions {
  steerId: string;
  /** Current session id; empty lets Java fill it from the bound session. */
  sessionId?: string;
  /** Epoch of the turn the steer targets; empty lets Java fill it in. */
  runtimeSessionEpoch?: string;
}

export interface UseMessageSenderOptions {
  t: TFunction;
  addToast: (message: string, type?: 'info' | 'success' | 'warning' | 'error') => void;
  currentProvider: string;
  selectedModel: string;
  permissionMode: PermissionMode;
  reasoningEffort: ReasoningEffort;
  claudeUltracode?: boolean;
  geminiSandbox?: boolean;
  codexFastMode: CodexFastMode;
  codexCollaborationMode?: 'default' | 'plan';
  codexApprovalPreset?: 'request' | 'auto' | 'sandboxed-auto' | 'full-access';
  codexSandboxSelection?: 'read-only' | 'workspace-write' | 'danger-full-access';
  codexNativeAutoReviewAvailable: boolean;
  dshPreset?: string;
  ompApprovalMode?: OmpApprovalMode;
  selectedAgent: SelectedAgent | null;
  sdkStatusLoading: boolean;
  currentSdkInstalled: boolean;
  chatInputRef: RefObject<ChatInputBoxHandle | null>;
  messagesContainerRef: RefObject<HTMLDivElement | null>;
  isUserAtBottomRef: RefObject<boolean>;
  userPausedRef: RefObject<boolean>;
  isStreamingRef: RefObject<boolean>;
  setMessages: React.Dispatch<React.SetStateAction<ClaudeMessage[]>>;
  setLoading: React.Dispatch<React.SetStateAction<boolean>>;
  setLoadingStartTime: React.Dispatch<React.SetStateAction<number | null>>;
  setStreamingActive: React.Dispatch<React.SetStateAction<boolean>>;
  setSettingsInitialTab: React.Dispatch<React.SetStateAction<any>>;
  setCurrentView: React.Dispatch<React.SetStateAction<ViewMode>>;
  forceCreateNewSession: () => void;
  handleModeSelect?: (mode: PermissionMode) => void;
  longContextEnabled?: boolean;
  openContextUsageDialog: (requestId?: string | null, loading?: boolean) => void;
  closeContextUsageDialog: (requestId?: string | null) => boolean;
  startCodexCompaction: () => boolean;
  codexTurnActive?: boolean;
  codexCompactionPending?: boolean;
}

/**
 * Handles message building, validation, and sending to the backend.
 */
export function useMessageSender({
  t,
  addToast,
  currentProvider,
  selectedModel,
  permissionMode,
  reasoningEffort,
  claudeUltracode = false,
  geminiSandbox = false,
  codexFastMode,
  codexCollaborationMode = 'default',
  codexApprovalPreset: savedCodexPreset = 'request',
  codexSandboxSelection = 'workspace-write',
  codexNativeAutoReviewAvailable,
  dshPreset,
  ompApprovalMode,
  selectedAgent,
  sdkStatusLoading,
  currentSdkInstalled,
  chatInputRef,
  messagesContainerRef,
  isUserAtBottomRef,
  userPausedRef,
  isStreamingRef,
  setMessages,
  setLoading,
  setLoadingStartTime,
  setStreamingActive,
  setSettingsInitialTab,
  setCurrentView,
  forceCreateNewSession,
  handleModeSelect,
  longContextEnabled,
  openContextUsageDialog,
  closeContextUsageDialog,
  startCodexCompaction,
  codexTurnActive = false,
  codexCompactionPending = false,
}: UseMessageSenderOptions) {
  // Retry a blocked message when switching to Suggest removes an auto-review conflict.
  const codexApprovalPreset = codexRequiresManualFileReview(permissionMode) ? 'request' : savedCodexPreset;
  // Queued messages stay queued while a restored Ultra choice is unconfirmed.
  const codexCapabilities = useSyncExternalStore(subscribeCodexReasoningCapabilities, getCodexReasoningCapabilities);
  const claudeMappingPending = useSyncExternalStore(subscribeClaudeModelMappingPending, getClaudeModelMappingPending);
  const claudeCapabilitiesPending = currentProvider === 'claude' && claudeMappingPending;
  const reasoningCapabilitiesUnconfirmed = (currentProvider === 'codex' && reasoningEffort === 'ultra'
    && codexCapabilities.status !== 'ready' && !codexCapabilities.effortsByModel.get(selectedModel)?.includes('ultra'))
    || claudeCapabilitiesPending;
  // Pending capabilities pause the queue. A refresh must not retry an
  // unrelated refusal (e.g. a missing SDK or a refused bridge handoff).
  const queueRetryKey = useMemo(() => ({}), [currentProvider, selectedModel,
    reasoningEffort, sdkStatusLoading, currentSdkInstalled, codexApprovalPreset, codexSandboxSelection]);
  /**
   * Check if the input is a new session command
   */
  const checkNewSessionCommand = useCallback((text: string): boolean => {
    const parsed = parseCodexCommand(text);
    if (parsed && parsed.kind === 'new') {
      forceCreateNewSession();
      return true;
    }
    return false;
  }, [forceCreateNewSession]);

  /**
   * Check for local-handled slash commands (/resume, /plan)
   * Returns true if the command was handled locally
   * Note: This is also checked in App.tsx handleSubmit to bypass loading queue
   */
  const checkLocalCommand = useCallback((text: string): boolean => {
    const parsed = parseCodexCommand(text);
    if (!parsed) return false;

    // /resume - open history view
    if (parsed.kind === 'resume') {
      setCurrentView('history');
      return true;
    }

    // A bare /plan switches the native collaboration mode; a command with a
    // body is handled by handleSubmit so the body is sent exactly once (Codex).
    // Claude keeps the legacy behavior for `/plan <args>`: switch the mode
    // instead of leaking the literal command text to the model.
    if (parsed.kind === 'plan'
      && (currentProvider === 'claude'
        || (currentProvider === 'codex' && !parsed.hasArguments))) {
      if (handleModeSelect) {
        handleModeSelect('plan');
        addToast(t('chat.planModeEnabled', { defaultValue: 'Plan mode enabled' }), 'info');
      }
      return true;
    }

    return false;
  }, [setCurrentView, handleModeSelect, currentProvider, addToast, t]);

  const checkCodexControlCommand = useCallback((text: string): MessageDispatchResult | null => {
    if (currentProvider !== 'codex') return null;
    const parsed = parseCodexCommand(text);
    if (!parsed) return null;
    if (parsed.kind === 'compact') {
      if (parsed.hasArguments) {
        addToast(t('chat.codexCompactUsage', { defaultValue: 'Use /compact without arguments' }), 'info');
        return 'handled';
      }
      return startCodexCompaction() ? 'started' : 'blocked';
    }
    if (parsed.kind === 'review') {
      if (parsed.hasArguments) {
        addToast(t('chat.codexReviewUsage', { defaultValue: 'Use /review without arguments' }), 'info');
        return 'handled';
      }
      if (sendBridgeEvent('codex_review', JSON.stringify({}))) {
        addToast(t('chat.codexReviewStarted', { defaultValue: 'Codex is reviewing the workspace' }), 'info');
        return 'started';
      } else {
        addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
        return 'refused';
      }
    }
    if (parsed.kind === 'diff') {
      if (parsed.hasArguments) {
        addToast(t('chat.codexDiffUsage', { defaultValue: 'Use /diff without arguments' }), 'info');
        return 'handled';
      }
      if (!sendBridgeEvent('codex_read_workspace_diff', JSON.stringify({}))) {
        addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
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
  }, [currentProvider, addToast, t, setSettingsInitialTab, setCurrentView, startCodexCompaction]);

  /**
   * Check for context usage command (/context)
   * Opens the plugin's context window dialog for Claude. OMP has a /context of
   * its own, so there the command is sent on like any other.
   */
  const checkContextCommand = useCallback((text: string): boolean => {
    if (!isLocalContextCommand(text, currentProvider)) return false;
    const command = text.split(WHITESPACE_REGEX)[0].toLowerCase();
    if (currentProvider !== 'claude') {
      addToast(t('chat.commandProviderOnly', {
        command,
        provider: 'Claude',
        defaultValue: `${command} is only available for Claude provider`,
      }), 'warning');
      return true;
    }

    const requestId = createContextUsageRequestId();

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
      addToast(t('chat.bridgeUnavailable', {
        defaultValue: 'Bridge is not available right now',
      }), 'error');
    }
    return true;
  }, [currentProvider, selectedModel, longContextEnabled, addToast, t, openContextUsageDialog, closeContextUsageDialog]);

  /**
   * Check for side question command (/btw)
   * Opens the floating side-question panel without touching the main
   * conversation transcript or loading state.
   */
  const checkSideQuestionCommand = useCallback((text: string, attachments?: Attachment[]): boolean => {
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
    if (!sent) {
      addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
    }
    return true;
  }, [currentProvider, selectedModel, longContextEnabled, addToast, t]);

  /**
   * Check for unimplemented slash commands (OMP implements /plugins itself)
   */
  const checkUnimplementedCommand = useCallback((text: string): boolean => {
    if (!text.startsWith('/') || currentProvider === 'omp') return false;

    const command = text.split(/\s+/)[0].toLowerCase();
    const unimplementedCommands = ['/plugin', '/plugins'];

    if (unimplementedCommands.includes(command)) {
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
      return true;
    }
    return false;
  }, [t, setMessages, currentProvider]);

  /**
   * Build content blocks for the user message
   */
  const buildUserContentBlocks = useCallback((
    text: string,
    attachments: Attachment[] | undefined
  ): ClaudeContentBlock[] => {
    const blocks: ClaudeContentBlock[] = [];

    const hasImageAttachments = Array.isArray(attachments) &&
      attachments.some(att => att.mediaType?.startsWith('image/'));

    if (Array.isArray(attachments) && attachments.length > 0) {
      for (const att of attachments) {
        if (att.mediaType?.startsWith('image/')) {
          blocks.push({
            type: 'image',
            src: `data:${att.mediaType};base64,${att.data}`,
            mediaType: att.mediaType,
          });
        } else {
          blocks.push({
            type: 'attachment',
            fileName: att.fileName,
            mediaType: att.mediaType,
          });
        }
      }
    }

    // Filter placeholder text: skip if there are image attachments and text is placeholder
    const isPlaceholderText = text && text.trim().startsWith('[Uploaded ');

    if (text && !(hasImageAttachments && isPlaceholderText)) {
      blocks.push({ type: 'text', text });
    }

    return blocks;
  }, []);

  /**
   * Send message to backend
   */
  const sendMessageToBackend = useCallback((
    text: string,
    attachments: Attachment[] | undefined,
    agentInfo: { id: string; name: string; prompt?: string } | null,
    fileTagsInfo: { displayPath: string; absolutePath: string }[] | null,
    requestedPermissionMode: PermissionMode,
    clientMessageId: string
  ) => {
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;
    const effectivePermissionMode: PermissionMode = requestedPermissionMode;
    console.debug('[ModeSync][Frontend] send request mode', {
      provider: currentProvider,
      requestedMode: requestedPermissionMode,
      effectiveMode: effectivePermissionMode,
    });

    // Read current capabilities synchronously: a settled catalog can arrive
    // before the picker's reconciliation effect updates the selected effort.
    const codexEfforts = currentProvider === 'codex' ? codexModelReasoningEfforts(selectedModel) : undefined;
    // omp resolves a level its model lacks by itself, so its stored effort goes out unchanged;
    // a Codex-only 'ultra' becomes omp's top level, which is what its picker shows.
    const effectiveEffort = currentProvider === 'omp'
      ? (reasoningEffort === 'ultra' ? 'max' : reasoningEffort)
      : currentProvider === 'codex' && reasoningEffort !== 'ultra'
        ? reasoningEffort
        : resolveCurrentReasoningLevel(reasoningEffort,
          getAvailableReasoningLevels(currentProvider, selectedModel, undefined, codexEfforts))?.id;
    const reasoningEffortPayload = effortPayload(currentProvider, selectedModel, effectiveEffort);
    // A reloaded page can still display the initial HTML value before Java
    // replays its settings. Omit the switch so that send uses the current tab value.
    const awaitingTabRecovery = window.__CCGUI_RECOVERY_RELOAD__ === true
      && window.__CCGUI_RECOVERY_STATE_APPLIED__ !== true;

    try {
      const payload = JSON.stringify({
        text,
        ...(hasAttachments ? { attachments: attachments!.map(attachment => ({
          fileName: attachment.fileName, mediaType: attachment.mediaType, data: attachment.data,
        })) } : {}),
        agent: agentInfo,
        fileTags: fileTagsInfo,
        permissionMode: effectivePermissionMode,
        clientMessageId,
        ...reasoningEffortPayload,
        ...(currentProvider === 'claude' ? { claudeUltracode } : {}),
        ...(currentProvider === 'gemini' && !awaitingTabRecovery ? { geminiSandbox } : {}),
        ...(currentProvider === 'dsh' ? { dshPreset: dshPreset || '' } : {}),
        ...(currentProvider === 'omp' ? { ompApprovalMode: ompApprovalMode || OMP_APPROVAL_DEFAULT } : {}),
        codexFastMode,
        ...(currentProvider === 'codex' ? {
          codexSettings: {
            collaborationMode: effectivePermissionMode === 'plan' ? 'plan' : codexCollaborationMode,
            approvalPreset: savedCodexPreset,
            sandboxSelection: codexSandboxSelection,
            skills: selectedCodexSkillInputs(text),
          },
        } : {}),
      });
      // Catalog refreshes can change a route's capability without changing its id.
      // Re-sync at send time so restored or queued messages cannot use stale 1M state.
      if (currentProvider === 'claude' && selectedModel.startsWith('ccs-claude-')) {
        if (!sendBridgeEvent('set_model', apply1MContextSuffix(selectedModel, longContextEnabled ?? false))) return false;
      }
      return sendBridgeEvent(hasAttachments ? 'send_message_with_attachments' : 'send_message', payload);
    } catch {
      // Losing attachments changes the user's task; never retry it as text-only work.
      return false;
    }
  }, [claudeUltracode, savedCodexPreset, codexCollaborationMode, codexFastMode, codexNativeAutoReviewAvailable,
    codexSandboxSelection, currentProvider, dshPreset, geminiSandbox, ompApprovalMode, selectedModel, reasoningEffort, longContextEnabled]);

  /**
   * Execute message sending (from queue or directly)
   */
  const executeMessage = useCallback((
    content: string,
    attachments?: Attachment[],
    fileReferences?: Record<string, string>,
    permissionModeOverride?: PermissionMode,
  ): MessageDispatchResult => {
    if (getSessionTransitionPending()) return 'blocked';
    // Expand inline quote chips (tokens) into their full Markdown blockquotes.
    const text = messageText(content, currentProvider === 'claude' ? fileReferences : undefined);
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!text && !hasAttachments) return 'handled';

    if (currentProvider === 'codex' && isCodexUltraCapabilityUnconfirmed(selectedModel, reasoningEffort)) {
      addToast(t(getCodexReasoningCapabilities().status === 'unavailable'
        ? 'chat.codexUltraCapabilitiesUnavailable' : 'chat.codexUltraCapabilitiesLoading', {
        defaultValue: getCodexReasoningCapabilities().status === 'unavailable'
          ? 'Could not verify Ultra availability. Retry loading models or choose another effort.'
          : 'Checking Ultra availability. Try sending again when model loading finishes.',
      }), 'info');
      return 'blocked';
    }

    // Read the live state: a queued or edited draft can be dispatched after
    // the render that captured `claudeCapabilitiesPending` went stale.
    if (currentProvider === 'claude' && getClaudeModelMappingPending()) {
      return 'blocked';
    }

    // Suggest enforces human review and read-only access regardless of saved
    // preferences. A /plan message can override the picker for this turn.
    const turnMode = permissionModeOverride ?? permissionMode;
    if (currentProvider === 'codex'
      && !codexRequiresManualFileReview(turnMode)
      && savedCodexPreset === 'auto'
      && codexSandboxSelection === 'danger-full-access') {
      addToast(t('chat.codexSandboxConflict', {
        defaultValue: 'Codex automatic review cannot use danger-full-access. Choose workspace-write or request approval.',
      }), 'warning');
      return 'blocked';
    }

    // Same gate as the input box: a provider that is already installed must
    // not wait on the shared Claude/Codex SDK query.
    if (sdkStatusLoading && !currentSdkInstalled) {
      addToast(t('chat.sdkStatusLoading'), 'info');
      return 'blocked';
    }
    if (!currentSdkInstalled) {
      addToast(
        t('chat.sdkNotInstalled', { provider: currentProvider === 'codex' ? 'Codex' : 'Claude Code' }) + ' ' + t('chat.goInstallSdk'),
        'warning'
      );
      setSettingsInitialTab('dependencies');
      setCurrentView('settings');
      return 'blocked';
    }

    // Build user message content blocks
    const userContentBlocks = buildUserContentBlocks(text, attachments);
    if (userContentBlocks.length === 0) return 'handled';

    // Create and add user message (optimistic update)
    const userMessage: ClaudeMessage = {
      type: 'user',
      content: text || '',
      timestamp: new Date().toISOString(),
      isOptimistic: true,
      raw: { clientMessageId: createContextUsageRequestId(), message: { content: userContentBlocks } },
    };
    window.__resetActiveInterTurnId?.();
    setMessages((prev) => [...prev, userMessage]);

    // Set loading state
    setLoading(true);
    setLoadingStartTime(Date.now());
    // Arm the pending-stream-start marker: until this turn's [STREAM_START]
    // (or an error snapshot) arrives, late backend cleanup echoes from a just
    // interrupted turn must not reset the loading state (see streamLifecycle.ts).
    markPendingStreamStart(currentProvider === 'codex'
      ? (userMessage.raw as { clientMessageId: string }).clientMessageId : undefined);

    // Scroll to bottom
    userPausedRef.current = false;
    isUserAtBottomRef.current = true;
    requestAnimationFrame(() => {
      if (messagesContainerRef.current) {
        messagesContainerRef.current.scrollTop = messagesContainerRef.current.scrollHeight;
      }
    });

    // Sync provider setting
    const providerSynced = sendBridgeEvent('set_provider', currentProvider);

    // Build agent info
    const agentInfo = selectedAgent ? {
      id: selectedAgent.id,
      name: selectedAgent.name,
      prompt: selectedAgent.prompt,
    } : null;

    const fileTags = fileReferences === undefined
      ? (chatInputRef.current?.getFileTags() ?? []).map(({ displayPath, absolutePath }) => ({ displayPath, absolutePath }))
      : Object.entries(fileReferences).map(([displayPath, absolutePath]) => ({ displayPath, absolutePath }));

    // Send message to backend
    const sent = providerSynced && sendMessageToBackend(
      text,
      attachments,
      agentInfo,
      fileTags.length ? fileTags : null,
      turnMode,
      (userMessage.raw as { clientMessageId: string }).clientMessageId,
    );
    if (!sent) {
      clearPendingStreamStart();
      setLoading(false);
      setLoadingStartTime(null);
      setStreamingActive(false);
      // The queue/draft still owns refused work; remove only this speculative
      // bubble so retrying it cannot produce a duplicate user message.
      setMessages(prev => prev.filter(message => message !== userMessage));
      addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
      return 'refused';
    }
    return 'started';
  }, [
    sdkStatusLoading,
    currentSdkInstalled,
    currentProvider,
    selectedModel,
    reasoningEffort,
    dshPreset,
    ompApprovalMode,
    permissionMode,
    savedCodexPreset,
    codexSandboxSelection,
    selectedAgent,
    buildUserContentBlocks,
    sendMessageToBackend,
    addToast,
    t,
  ]);

  /**
   * Inject a queued message into the live turn instead of waiting for the
   * turn to finish.
   *
   * The text is built exactly like `executeMessage` does, but the quotes are
   * restored from the queued item's snapshot first: the input prunes quote
   * tokens once the message leaves it, so without `restoreQuotes` a steered
   * message would reach the CLI with its quoted code replaced by an empty
   * string (R2-4).
   *
   * This path deliberately does not touch the loading state or add an
   * optimistic bubble: the running turn keeps streaming, and the transcript
   * row is owned by the steer receipt flow.
   */
  const steerMessage = useCallback((
    item: QueuedMessage,
    opts: SteerMessageOptions,
  ): MessageDispatchResult => {
    // The input pruned these once the message left it; restore before the
    // tokens are expanded or the quote text becomes an empty string (R2-4).
    restoreQuotes(item.quotes);
    // Same text construction as executeMessage (see above).
    const text = messageText(item.content, item.fileReferences);
    const attachments = item.attachments;
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!text && !hasAttachments) return 'handled';

    // Contract 2.1: only these five fields travel on the bridge. Java fills a
    // blank sessionId / runtimeSessionEpoch from the bound session, so an
    // unknown value stays an empty string rather than a guessed one.
    const payload = JSON.stringify({
      steerId: opts.steerId,
      text,
      ...(hasAttachments ? {
        attachments: attachments!.map(attachment => ({
          fileName: attachment.fileName,
          mediaType: attachment.mediaType,
          data: attachment.data,
        })),
      } : {}),
      sessionId: opts.sessionId ?? '',
      runtimeSessionEpoch: opts.runtimeSessionEpoch ?? '',
    });
    if (!sendBridgeEvent('steer_message', payload)) {
      // Without the bridge no receipt can ever arrive, so fail here instead of
      // leaving the row waiting on a timer.
      addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
      return 'blocked';
    }
    return 'started';
  }, [addToast, t]);

  /**
   * Handle message submission (from ChatInputBox)
   */
  const handleSubmit = useCallback((content: string, attachments?: Attachment[], fileReferences?: Record<string, string>): MessageDispatchResult => {
    // Native commands such as /review bypass executeMessage, so guard their
    // dispatch too while Java is deciding whether a session swap can commit.
    if (getSessionTransitionPending()) return 'blocked';
    const text = content.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
    const hasAttachments = Array.isArray(attachments) && attachments.length > 0;

    if (!text && !hasAttachments) return 'handled';

    // Check new session commands
    if (checkNewSessionCommand(text)) return 'handled';

    // Check local-handled commands (/resume, /plan)
    if (checkLocalCommand(text)) return 'handled';

    // /plan with a body changes mode and submits only the body.
    const parsedCommand = parseCodexCommand(text);
    if (currentProvider === 'codex' && parsedCommand?.kind === 'plan') {
      const body = parsedCommand.body;
      if (body && handleModeSelect) {
        handleModeSelect('plan');
        return executeMessage(body, attachments, fileReferences, 'plan');
      }
      return 'blocked';
    }

    if (currentProvider === 'codex' && parsedCommand?.kind === 'init') {
      const initPrompt = 'Inspect this repository and create or update AGENTS.md with concise instructions for working in it.'
        + (parsedCommand.body ? `\n\nAdditional instructions: ${parsedCommand.body}` : '');
      return executeMessage(initPrompt, attachments, fileReferences);
    }

    const controlResult = checkCodexControlCommand(text);
    if (controlResult) return controlResult;

    // Check context usage command (/context)
    if (checkContextCommand(text)) return 'handled';

    // Check side question command (/btw)
    if (checkSideQuestionCommand(text, attachments)) return 'handled';

    // Check for unimplemented commands
    if (checkUnimplementedCommand(text)) return 'handled';

    // Execute message
    return executeMessage(content, attachments, fileReferences);
  }, [checkNewSessionCommand, checkLocalCommand, checkContextCommand, checkSideQuestionCommand, checkCodexControlCommand, checkUnimplementedCommand, executeMessage, currentProvider, handleModeSelect]);

  /**
   * Interrupt the current session
   */
  const interruptSession = useCallback(() => {
    if (!sendBridgeEvent('interrupt_session')) {
      addToast(t('chat.bridgeUnavailable', { defaultValue: 'Bridge is not available right now' }), 'error');
      return false;
    }
    // Keep the queue gated until onStreamEnd/showLoading(false). An active
    // native Codex turn has its own gate released by operationDone.
    if (codexTurnActive && !codexCompactionPending) {
      setLoading(false);
      setLoadingStartTime(null);
      setStreamingActive(false);
      isStreamingRef.current = false;
    }
    return true;
  }, [addToast, t, codexTurnActive, codexCompactionPending, setLoading, setLoadingStartTime, setStreamingActive, isStreamingRef]);

  return {
    handleSubmit,
    executeMessage,
    steerMessage,
    interruptSession,
    reasoningCapabilitiesUnconfirmed,
    queueRetryKey,
  };
}
