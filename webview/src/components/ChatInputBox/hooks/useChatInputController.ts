import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getDraftIdentity, getTranscriptIdentity, subscribeTranscript } from '../../../utils/sessionTransitionState';
import { LINE_SUFFIX, registerFileAlias } from '../utils/fileReferences';
import type { TFunction } from 'i18next';
import type {
  Attachment,
  ChatInputBoxHandle,
  ChatInputBoxProps,
  PermissionMode,
  SendShortcut,
} from '../types.js';
import { DEFAULT_CLAUDE_MODEL_ID } from '../types.js';
import {
  useOpenSourceBannerState,
  useChatInputAttachmentsCoordinator,
  useResetAttachmentsOnSessionChange,
  useTooltip,
  useSubmitHandler,
  usePromptEnhancer,
  useChatInputSelectionController,
  useKeyboardHandler,
  useControlledValueSync,
  useNativeEventCapture,
  usePasteAndDrop,
  useGlobalCallbacks,
  useResizableChatInputBox,
} from './index.js';
import { useChatInputTextPipeline } from './useChatInputTextPipeline.js';
import { SessionContext } from '../../../contexts/SessionContext.js';
import { useUIState } from '../../../contexts/UIStateContext.js';
import { useContextMenu } from '../../../hooks/useContextMenu.js';
import { useArtifactReviews } from './useArtifactReviews';

interface UseChatInputControllerOptions
  extends Pick<
    ChatInputBoxProps,
    | 'attachments'
    | 'value'
    | 'onSubmit'
    | 'reasoningEffort'
    | 'onInput'
    | 'onAddAttachment'
    | 'onRemoveAttachment'
    | 'onModeSelect'
    | 'onModelSelect'
    | 'onClearContext'
    | 'onAutoOpenFileEnabledChange'
    | 'onInstallSdk'
    | 'addToast'
    | 'onAgentSelect'
    | 'onOpenAgentSettings'
    | 'onOpenPromptSettings'
  > {
  selectedModel: string;
  currentProvider: string;
  sendShortcut: SendShortcut;
  sdkInstalled: boolean;
  sdkStatusLoading: boolean;
  t: TFunction;
  ref: React.ForwardedRef<ChatInputBoxHandle>;
}

/**
 * useChatInputController - State/logic controller for ChatInputBox.
 *
 * Composes the attachments coordinator, session-change reset, text pipeline,
 * submit/enhancer/selection/keyboard/paste hooks and the resizable container,
 * returning everything the ChatInputBox JSX needs. Keeping this wiring here
 * gives the component a small render surface while the hooks own each event
 * stream and its lifecycle.
 */
export function useChatInputController({
  selectedModel = DEFAULT_CLAUDE_MODEL_ID,
  currentProvider = 'claude',
  reasoningEffort = 'high',
  attachments: externalAttachments,
  value,
  onSubmit,
  onInput,
  onAddAttachment,
  onRemoveAttachment,
  onModeSelect,
  onModelSelect,
  onClearContext,
  onAutoOpenFileEnabledChange,
  sendShortcut = 'enter',
  sdkInstalled = true,
  sdkStatusLoading = false,
  onInstallSdk,
  addToast,
  onAgentSelect,
  onOpenAgentSettings,
  onOpenPromptSettings,
  t,
  ref,
}: UseChatInputControllerOptions) {
  const { setSettingsInitialTab, setCurrentView } = useUIState();

  const { showOpenSourceBanner, handleDismissOpenSourceBanner } = useOpenSourceBannerState();
  const {
    attachments,
    setInternalAttachments,
    clearAttachmentsDraft,
    handleAddAttachment,
    handleRemoveAttachment,
  } = useChatInputAttachmentsCoordinator({
    externalAttachments,
    onAddAttachment,
    onRemoveAttachment,
  });

  // Imperative draft-attachment access used when a queued message is restored
  // for editing. Controlled attachments stay owned by the parent, so replacing
  // them through the imperative handle is a no-op there.
  const getDraftAttachments = useCallback(() => attachments, [attachments]);
  const setDraftAttachments = useCallback((next: Attachment[]): boolean => {
    if (externalAttachments !== undefined) return false;
    setInternalAttachments(next);
    return true;
  }, [externalAttachments, setInternalAttachments]);
  // Lets a caller vet a restore before it removes anything from the queue.
  const canApplyDraftAttachments = useCallback(
    () => externalAttachments === undefined,
    [externalAttachments],
  );

  // Attachments and pending pastes follow the editable draft. Reviews belong
  // to the original session even when the user takes the draft to another CLI.
  const draftIdentity = useSyncExternalStore(subscribeTranscript, getDraftIdentity);
  const sessionCtx = useContext(SessionContext);
  const artifactReviews = useArtifactReviews();
  const reviewSessionRef = useRef(sessionCtx?.currentSessionId ?? null);
  useEffect(() => {
    const next = sessionCtx?.currentSessionId ?? null;
    // null -> first assigned ID is the same conversation, not a session reset.
    if (reviewSessionRef.current !== null && reviewSessionRef.current !== next) {
      pathMappingRef.current.clear();
      artifactReviews.reset();
    }
    reviewSessionRef.current = next;
  }, [sessionCtx?.currentSessionId, artifactReviews.reset]);
  const clearInternalAttachments = useCallback(() => {
    setInternalAttachments([]);
    clearAttachmentsDraft?.();
  }, [setInternalAttachments, clearAttachmentsDraft]);
  useResetAttachmentsOnSessionChange({
    currentSessionId: draftIdentity,
    isControlled: externalAttachments !== undefined,
    clearInternalAttachments,
  });

  // Input element refs and state
  const containerRef = useRef<HTMLDivElement>(null);
  const editableRef = useRef<HTMLDivElement>(null);
  const editableWrapperRef = useRef<HTMLDivElement>(null);
  const submittedOnEnterRef = useRef(false);
  const completionSelectedRef = useRef(false);
  const [hasContent, setHasContent] = useState(false);

  const {
    getTextContent,
    invalidateCache,
    pathMappingRef,
    extractFileTags,
    renderQuoteTags,
    renderTagsNowIfSafe,
    clearInput,
    adjustHeight,
    closeAllCompletions,
    cancelPendingInput,
    flushPendingInput,
    notifyInput,
    handleInput,
    isComposingRef,
    lastCompositionEndTimeRef,
    handleCompositionStart,
    handleCompositionEnd,
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    inlineCompletion,
    recordInputHistory,
    handleHistoryKeyDown,
    handleMacCursorMovement,
  } = useChatInputTextPipeline({
    editableRef,
    setHasContent,
    onInput,
    currentProvider,
    onAgentSelect,
    onOpenAgentSettings,
    onOpenPromptSettings,
  });

  // Existing file chips carry their own paths. Drop old lookup aliases even
  // when the draft survives a CLI switch between two anonymous chats.
  useLayoutEffect(() => {
    let identity = getTranscriptIdentity();
    return subscribeTranscript(() => {
      if (identity === getTranscriptIdentity()) return;
      identity = getTranscriptIdentity();
      pathMappingRef.current.clear();
    });
  }, [pathMappingRef]);

  // Tooltip hook
  const { tooltip, handleMouseOver, handleMouseLeave } = useTooltip({
    containerRef: editableRef,
  });

  // Context menu hook
  const ctxMenu = useContextMenu();

  // Paste ownership and readiness must be available to every submit entry point.
  const {
    handlePaste,
    handleDragOver,
    handleDrop,
    isPreparingImages,
    hasPendingImagePastes,
    invalidateImagePastes,
  } = usePasteAndDrop({
    editableRef,
    pathMappingRef,
    getTextContent,
    adjustHeight,
    renderFileTags: renderTagsNowIfSafe,
    setHasContent,
    setInternalAttachments,
    currentSessionId: draftIdentity,
    onInput: notifyInput,
    closeAllCompletions,
    handleInput,
    flushInput: flushPendingInput,
  });

  // Attachments stay retired with the old session; only the typed text returns, and never over new input.
  const restoreSubmittedText = useCallback((content: string) => {
    const editable = editableRef.current;
    if (!editable || getTextContent().replace(/[\u200B-\u200D\uFEFF]/g, '').trim()) return;
    editable.innerText = content;
    setHasContent(!!content.trim());
    invalidateCache();
    adjustHeight();
    renderTagsNowIfSafe();
    // Publish it so the persisted draft survives a webview reload.
    notifyInput(content);
  }, [getTextContent, invalidateCache, adjustHeight, renderTagsNowIfSafe, notifyInput]);

  const handleSubmit = useSubmitHandler({
    getTextContent,
    extractFileTags,
    captureReviewSubmission: artifactReviews.captureSubmission,
    invalidateCache,
    attachments,
    sdkStatusLoading,
    sdkInstalled,
    currentProvider,
    clearInput,
    selectedModel,
    reasoningEffort,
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
    restoreText: restoreSubmittedText,
    onSubmit,
    onInstallSdk,
    addToast,
    t,
  });

  // Prompt enhancer hook
  const {
    isEnhancing,
    showEnhancerDialog,
    originalPrompt,
    enhancedPrompt,
    feedback,
    usageInfo,
    handleEnhancePrompt,
    handleUseEnhancedPrompt,
    handleKeepOriginalPrompt,
    handleCloseEnhancerDialog,
  } = usePromptEnhancer({
    editableRef,
    getTextContent,
    setHasContent,
    onInput: notifyInput,
    currentProvider,
    selectedModel,
  });

  // Retire both pending callbacks and completed results with their draft.
  useLayoutEffect(handleCloseEnhancerDialog, [draftIdentity, handleCloseEnhancerDialog]);

  const handleOpenPromptEnhancerSettings = useCallback(() => {
    handleCloseEnhancerDialog();
    setSettingsInitialTab('promptEnhancer');
    setCurrentView('settings');
  }, [handleCloseEnhancerDialog, setSettingsInitialTab, setCurrentView]);

  const {
    focusInput,
    applyInlineCompletion,
    handleCtxMenuCut,
    handleClearFileContext,
    handleRequestEnableFileContext,
  } = useChatInputSelectionController({
    ref,
    editableRef,
    getTextContent,
    invalidateCache,
    cancelPendingInput,
    invalidateImagePastes,
    setHasContent,
    adjustHeight,
    clearInput,
    hasContent,
    extractFileTags,
    getAttachments: getDraftAttachments,
    setAttachments: setDraftAttachments,
    canApplyAttachments: canApplyDraftAttachments,
    hasPendingImagePastes,
    renderTags: renderTagsNowIfSafe,
    restoreFileReferences: references => {
      // Existing chips already carry their own targets. Later selections must
      // not turn plain text in an older draft into new file references.
      pathMappingRef.current.clear();
      for (const [display, absolute] of Object.entries(references)) {
        registerFileAlias(pathMappingRef.current, display, absolute);
        registerFileAlias(pathMappingRef.current, display.replace(LINE_SUFFIX, ''), absolute);
      }
    },
    inlineCompletion,
    handleInput,
    ctxMenu,
    onClearContext,
    onAutoOpenFileEnabledChange,
  });

  const { onKeyDown: handleKeyDown, onKeyUp: handleKeyUp } = useKeyboardHandler({
    isComposingRef,
    lastCompositionEndTimeRef,
    sendShortcut,
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    handleMacCursorMovement,
    handleHistoryKeyDown,
    // Inline completion: Tab key applies suggestion
    inlineCompletion: inlineCompletion.hasSuggestion ? {
      applySuggestion: applyInlineCompletion,
    } : undefined,
    completionSelectedRef,
    submittedOnEnterRef,
    handleSubmit,
  });

  useControlledValueSync({
    value,
    editableRef,
    isComposingRef,
    getTextContent,
    setHasContent,
    adjustHeight,
    invalidateCache,
    cancelPendingInput,
    invalidateImagePastes,
    renderTags: renderTagsNowIfSafe,
  });

  useNativeEventCapture({
    editableRef,
    promptEnhancerOpen: showEnhancerDialog,
    isComposingRef,
    lastCompositionEndTimeRef,
    sendShortcut,
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
    completionSelectedRef,
    submittedOnEnterRef,
    handleSubmit,
    handleEnhancePrompt,
    handleCompositionEnd,
  });

  // JCEF can keep an effect event's first submit callback and dialog state.
  // Register the committed handler only while the editor owns Send.
  useLayoutEffect(() => {
    if (showEnhancerDialog) return;
    const handler = () => {
      if (!isComposingRef.current && !submittedOnEnterRef.current) handleSubmit();
    };
    document.addEventListener('ideaSend', handler);
    return () => document.removeEventListener('ideaSend', handler);
  }, [handleSubmit, isComposingRef, showEnhancerDialog]);

  /**
   * Handle mode select
   */
  const handleModeSelect = useCallback(
    (mode: PermissionMode) => {
      onModeSelect?.(mode);
    },
    [onModeSelect]
  );

  /**
   * Handle model select
   */
  const handleModelSelect = useCallback(
    (modelId: string) => {
      onModelSelect?.(modelId);
    },
    [onModelSelect]
  );

  // Global callbacks hook
  useGlobalCallbacks({
    editableRef,
    pathMappingRef,
    getTextContent,
    adjustHeight,
    renderFileTags: renderTagsNowIfSafe,
    renderQuoteTags,
    setHasContent,
    onInput: notifyInput,
    closeAllCompletions,
    focusInput,
  });

  const {
    isResizing: isResizingInputBox,
    containerStyle,
    editableWrapperStyle,
    getHandleProps,
    nudge,
  } = useResizableChatInputBox({
    containerRef,
    editableWrapperRef,
  });

  const promptEnhancer = {
    isOpen: showEnhancerDialog,
    isLoading: isEnhancing,
    editableRef,
    enterKeyRefs: { isComposingRef, lastCompositionEndTimeRef, submittedOnEnterRef, completionSelectedRef },
    originalPrompt,
    enhancedPrompt,
    feedback,
    usageInfo,
    onUseEnhanced: handleUseEnhancedPrompt,
    onKeepOriginal: handleKeepOriginalPrompt,
    onClose: handleCloseEnhancerDialog,
    onOpenSettings: handleOpenPromptEnhancerSettings,
  };

  return {
    artifactReviews,
    attachments,
    handleAddAttachment,
    handleRemoveAttachment,
    showOpenSourceBanner,
    handleDismissOpenSourceBanner,
    containerRef,
    editableRef,
    editableWrapperRef,
    isResizingInputBox,
    containerStyle,
    editableWrapperStyle,
    getHandleProps,
    nudge,
    focusInput,
    handleMouseOver,
    handleMouseLeave,
    hasContent,
    isPreparingImages,
    handleInput,
    handleKeyDown,
    handleKeyUp,
    handleSubmit,
    handleCompositionStart,
    handleCompositionEnd,
    handlePaste,
    handleDragOver,
    handleDrop,
    ctxMenu,
    handleCtxMenuCut,
    handleClearFileContext,
    handleRequestEnableFileContext,
    isEnhancing,
    handleEnhancePrompt,
    promptEnhancer,
    handleModeSelect,
    handleModelSelect,
    inlineCompletion,
    tooltip,
    fileCompletion,
    commandCompletion,
    agentCompletion,
    promptCompletion,
    dollarCommandCompletion,
  };
}
