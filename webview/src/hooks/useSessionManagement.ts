import { useCallback, useEffect, useRef, useState } from 'react';
import { sendBridgeEvent } from '../utils/bridge';
import { getSkipNewSessionConfirm } from '../utils/skipNewSessionConfirm';
import { normalizeClaudeModelForBridge } from '../utils/customClaudeModels';
import { getSessionTransitionPending } from '../utils/sessionTransitionState';
import type { UseSessionManagementOptions } from './sessionManagementTypes';
import { useSessionCoordinator } from './useSessionCoordinator';
import { useHistoryDeletion } from './useHistoryDeletion';
import { useHistoryActions } from './useHistoryActions';

interface UseSessionManagementReturn {
  showNewSessionConfirm: boolean;
  showInterruptConfirm: boolean;
  suppressNextStatusToastRef: React.MutableRefObject<boolean>;
  createNewSession: () => void;
  forceCreateNewSession: () => void;
  forceCreateNewSessionWithProvider: (providerId: string, onAccepted?: () => void) => void;
  handleConfirmNewSession: () => void;
  handleCancelNewSession: () => void;
  handleConfirmInterrupt: () => void;
  handleCancelInterrupt: () => void;
  loadHistorySession: (sessionId: string, provider?: string, model?: string, agent?: string) => void;
  deleteHistorySession: (sessionId: string) => void;
  deleteHistorySessions: (sessionIds: string[]) => void;
  exportHistorySession: (sessionId: string, title: string) => void;
  toggleFavoriteSession: (sessionId: string) => void;
  updateHistoryTitle: (sessionId: string, newTitle: string) => void;
  applyHistoryTitleLocal: (sessionId: string, newTitle: string) => void;
  regenerateHistoryTitle: (sessionId: string) => void;
  /** Ends an in-flight regeneration (clears spinner state + fallback timer). */
  settleTitleRegeneration: (sessionId: string) => void;
  convertToCliSession: (sessionId: string) => void;
}

/**
 * Hook for managing session operations (create, load, delete, export, etc.)
 */
export function useSessionManagement(options: UseSessionManagementOptions): UseSessionManagementReturn {
  const {
    messages, loading, historyData, currentSessionId, currentProvider, setCurrentView, applyHistoryModel,
  } = options;
  const [showNewSessionConfirm, setShowNewSessionConfirm] = useState(false);
  const [showInterruptConfirm, setShowInterruptConfirm] = useState(false);
  const pendingActionRef = useRef<'newSession' | null>(null);
  const historyDataRef = useRef(historyData);
  useEffect(() => {
    historyDataRef.current = historyData;
  }, [historyData]);

  const transition = useSessionCoordinator(options);
  const { beginSessionTransition, dispatchTransition } = transition;
  const { suppressNextStatusToastRef, deleteHistorySession, deleteHistorySessions } =
    useHistoryDeletion(options, transition);
  const historyActions = useHistoryActions(options, historyDataRef);

  // Sibling callbacks can share the same closure context. Only capture the
  // confirmation decision so a long-lived command cannot retain old rows.
  const hasMessages = messages.length > 0;
  const createNewSession = useCallback(() => {
    // [FIX] Prioritize loading check - if AI is responding, must interrupt first
    // This prevents creating new session without stopping the current conversation
    if (loading) {
      // If loading (AI is responding), show interrupt confirmation.
      // NOTE: The "don't ask again" preference deliberately does NOT apply here —
      // interrupting an in-progress AI response is a more dangerous operation
      // and must always require explicit confirmation.
      pendingActionRef.current = 'newSession';
      setShowInterruptConfirm(true);
    } else if (hasMessages) {
      // If the user previously ticked "don't ask again", skip the dialog and
      // proceed directly. Preference is read fresh each call so the setting
      // page toggle takes effect immediately.
      if (getSkipNewSessionConfirm()) {
        if (!beginSessionTransition(null, null)) return;
        dispatchTransition('create_new_session');
        return;
      }
      // If there are messages but not loading, show new session confirmation
      pendingActionRef.current = 'newSession';
      setShowNewSessionConfirm(true);
    } else {
      // If empty and not loading, directly create new session
      if (!beginSessionTransition(null, null)) return;
      dispatchTransition('create_new_session');
    }
  }, [beginSessionTransition, hasMessages, loading, dispatchTransition]);

  // Force create new session (no confirmation, used by /clear /new /reset commands)
  const forceCreateNewSession = useCallback(() => {
    if (!beginSessionTransition(null, null)) return;
    dispatchTransition('create_new_session');
  }, [beginSessionTransition, dispatchTransition]);

  const forceCreateNewSessionWithProvider = useCallback((providerId: string, onAccepted?: () => void) => {
    if (!beginSessionTransition(null, null, { apply: onAccepted, preserveDraft: true })) return;
    dispatchTransition('create_new_session', { provider: providerId });
  }, [beginSessionTransition, dispatchTransition]);

  // Confirm new session
  const handleConfirmNewSession = useCallback(() => {
    setShowNewSessionConfirm(false);
    if (!beginSessionTransition(null, null)) return;
    dispatchTransition('create_new_session');
    pendingActionRef.current = null;
  }, [beginSessionTransition, dispatchTransition]);

  // Cancel new session
  const handleCancelNewSession = useCallback(() => {
    setShowNewSessionConfirm(false);
    pendingActionRef.current = null;
  }, []);

  // Confirm interrupt
  const handleConfirmInterrupt = useCallback(() => {
    setShowInterruptConfirm(false);
    // The backend transition owns interruption and resource release.
    if (!beginSessionTransition(null, null)) return;
    dispatchTransition('create_new_session');
    pendingActionRef.current = null;
  }, [beginSessionTransition, dispatchTransition]);

  // Cancel interrupt
  const handleCancelInterrupt = useCallback(() => {
    setShowInterruptConfirm(false);
    pendingActionRef.current = null;
  }, []);

  // Load history session
  const loadHistorySession = useCallback((
    sessionId: string,
    provider?: string,
    model?: string,
    agent?: string,
  ) => {
    const session = historyDataRef.current?.sessions?.find(s => s.sessionId === sessionId);
    const effectiveProvider = provider || session?.provider || currentProvider || 'claude';
    const effectiveModel = (model || session?.model || '').trim();
    const effectiveAgent = (agent || session?.agent || '').trim();

    const applyTargetModel = () => {
      if (effectiveModel && applyHistoryModel) {
        applyHistoryModel(effectiveProvider, effectiveModel, effectiveAgent || null);
      }
    };

    // Java stores the payload model verbatim, so normalize it here where the
    // custom model list lives: custom ids stay untouched, retired built-in ids
    // are mapped to their live replacement (same rule applyHistoryModel uses).
    const bridgeModel = effectiveModel
      ? (effectiveProvider === 'claude' ? normalizeClaudeModelForBridge(effectiveModel) : effectiveModel)
      : '';

    // Re-opening the session already active: soft-reload only — do NOT
    // beginSessionTransition (which clears messages and holds the transition
    // guard). The backend routes same-session (Claude and Codex alike) to the
    // in-place transcript refresh, which defers while a turn streams instead
    // of clearing the page under the live reply.
    const isSameSession = sessionId === currentSessionId;
    if (isSameSession && !getSessionTransitionPending()) {
      applyTargetModel();
      sendBridgeEvent('load_session', JSON.stringify({
        sessionId,
        provider: effectiveProvider,
        ...(bridgeModel ? { model: bridgeModel } : {}),
      }));
      setCurrentView('chat');
      return;
    }

    // Switching to a different session: interrupt first
    // if the AI is mid-reply, then do a full session swap.
    if (!beginSessionTransition(sessionId, session?.title ?? null, { apply: applyTargetModel })) return;
    dispatchTransition('load_session', {
      sessionId,
      provider: effectiveProvider,
      ...(bridgeModel ? { model: bridgeModel } : {}),
    });
    setCurrentView('chat');
  }, [applyHistoryModel, beginSessionTransition, currentProvider, setCurrentView, currentSessionId, dispatchTransition]);

  return {
    showNewSessionConfirm,
    showInterruptConfirm,
    suppressNextStatusToastRef,
    createNewSession,
    forceCreateNewSession,
    forceCreateNewSessionWithProvider,
    handleConfirmNewSession,
    handleCancelNewSession,
    handleConfirmInterrupt,
    handleCancelInterrupt,
    loadHistorySession,
    deleteHistorySession,
    deleteHistorySessions,
    ...historyActions,
  };
}
