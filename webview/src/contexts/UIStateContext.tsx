import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import ChangelogDialog from '../components/ChangelogDialog';
import type { AddToast, ToastMessage } from '../components/Toast';
import type { SettingsTab } from '../components/settings/SettingsSidebar';
import type { ProviderManageTab } from '../components/settings/ProviderTabSection';
import type { ContextInfo, ViewMode } from '../hooks';
import { DEFAULT_STATUS } from './MessagesContext';
import { forceWebviewRepaint } from '../utils/forceWebviewRepaint';
import { getDraftIdentity, getSessionTransitionPending, subscribeSessionTransition, subscribeTranscript } from '../utils/sessionTransitionState';
import { captureRecoveryAttachments, isValidAttachment, RecoveredAttachments, type RecoveredDraft } from '../components/ChatInputBox/hooks/useAttachmentPersistence';
import {
  deferDraftRestore, draftCacheKey, mirrorDraft, prepareRecoveryDraft, pruneDrafts, readInitialDraft, readSessionDraft,
  invalidateRecoveryDraft, recoveryDraftToken, writeDraft, type InitialDraft,
} from './draftStorage';

const DRAFT_SAVE_DEBOUNCE_MS = 200;
/** A stalled browser storage backend must not keep the whole chat blank. */
const DRAFT_RESTORE_TIMEOUT_MS = 1000;
const RECOVERY_DRAFT_RESTORE_TIMEOUT_MS = 3000;

let resolveChatMounted: () => void = () => {};
/**
 * Resolves after the chat tree, which waits for the draft restore, has mounted. Java replays the
 * session on frontend_ready, and some of its callbacks (stream start) have no pre-mount buffer.
 */
export const chatMounted = new Promise<void>((resolve) => {
  resolveChatMounted = resolve;
});

export interface UIStateContextValue {
  // Navigation
  currentView: ViewMode;
  setCurrentView: React.Dispatch<React.SetStateAction<ViewMode>>;
  settingsInitialTab: SettingsTab | undefined;
  setSettingsInitialTab: React.Dispatch<React.SetStateAction<SettingsTab | undefined>>;
  /** Deep link into Settings → Providers sub-tab (claude/codex/cli) */
  settingsProviderSubTab: ProviderManageTab | undefined;
  setSettingsProviderSubTab: React.Dispatch<React.SetStateAction<ProviderManageTab | undefined>>;

  // Toasts
  toasts: ToastMessage[];
  addToast: AddToast;
  dismissToast: (id: string) => void;
  clearToasts: () => void;

  // Misc dialogs that don't belong to useDialogManagement
  addModelDialogOpen: boolean;
  setAddModelDialogOpen: React.Dispatch<React.SetStateAction<boolean>>;
  openChangelogDialog: () => void;

  // Active editor context (file + selection)
  contextInfo: ContextInfo | null;
  setContextInfo: React.Dispatch<React.SetStateAction<ContextInfo | null>>;

  // Chat input draft (kept here for cross-view persistence)
  draftInput: string;
  pendingRecovery?: { restore: () => void; discard: () => void };
  setDraftInput: React.Dispatch<React.SetStateAction<string>>;

  // In-conversation search panel (Cmd/Ctrl+F)
  searchOpen: boolean;
  setSearchOpen: React.Dispatch<React.SetStateAction<boolean>>;
}

const UIStateContext = createContext<UIStateContextValue | null>(null);

/**
 * Provides view-level UI state: navigation (currentView), toast queue,
 * miscellaneous dialogs, active editor context info, and the chat input draft.
 *
 * Stage 3 of TASK-P1-01.
 */
export function UIStateProvider({ children }: { children: ReactNode }) {
  const [currentView, setCurrentView] = useState<ViewMode>('chat');
  const [settingsInitialTab, setSettingsInitialTab] = useState<SettingsTab | undefined>(undefined);
  const [settingsProviderSubTab, setSettingsProviderSubTab] = useState<ProviderManageTab | undefined>(undefined);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [addModelDialogOpen, setAddModelDialogOpen] = useState<boolean>(false);
  // Opening a chat should resume work; release notes remain available from the version tag.
  const [showChangelogDialog, setShowChangelogDialog] = useState(false);
  const [contextInfo, setContextInfo] = useState<ContextInfo | null>(null);
  const [draftInput, updateDraftInput] = useState<string>('');
  const [draftReady, setDraftReady] = useState(() => !draftCacheKey());
  const draftRef = useRef(draftInput);
  const [recoveredAttachments, setRecoveredAttachments] = useState<RecoveredDraft>({ current: undefined });
  const [pendingRecovery, setPendingRecovery] = useState<UIStateContextValue['pendingRecovery']>();
  const finishRecovery = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    finishRecovery.current?.();
    finishRecovery.current = undefined;
  }, [recoveredAttachments]);
  // Until the user (or a programmatic edit) changes the draft, storage holds the authoritative copy.
  const draftDirtyRef = useRef(false);
  const pendingSave = useRef(false);
  const persist = useCallback(() => {
    if (!pendingSave.current) return;
    pendingSave.current = false;
    void writeDraft(draftRef.current);
  }, []);
  const setDraftInput = useCallback<React.Dispatch<React.SetStateAction<string>>>((value) => {
    const next = typeof value === 'function' ? value(draftRef.current) : value;
    draftRef.current = next;
    draftDirtyRef.current = true;
    updateDraftInput(next);
    // Synchronous, so a reload that cuts the async Cache Storage write short keeps the text.
    pendingSave.current = true;
    if (!next || document.visibilityState === 'hidden') persist();
    else mirrorDraft(next);
  }, [persist]);
  const [searchOpen, setSearchOpen] = useState<boolean>(false);

  useEffect(() => {
    const key = draftCacheKey();
    if (!key) return;
    const owner = getDraftIdentity();
    const token = recoveryDraftToken();
    let active = true;
    let timedOut = false;
    let initialImageIds: string[] = [];
    let release: (() => void) | undefined;
    const current = () => active && key === draftCacheKey() && owner === getDraftIdentity() && !getSessionTransitionPending();
    const timer = window.setTimeout(() => {
      timedOut = true;
      if (token) {
        release = deferDraftRestore();
        initialImageIds = captureRecoveryAttachments()?.map(image => image.id) ?? [];
      }
      if (!draftDirtyRef.current) {
        draftRef.current = readSessionDraft();
        updateDraftInput(draftRef.current);
      }
      setDraftReady(true);
    }, token ? RECOVERY_DRAFT_RESTORE_TIMEOUT_MS : DRAFT_RESTORE_TIMEOUT_MS);

    const stop = () => {
      active = false;
      unsubscribe();
      unsubscribeTransition();
      window.clearTimeout(timer);
    };
    const discard = () => {
      stop();
      setPendingRecovery(undefined);
      setDraftReady(true);
      release?.();
    };
    const checkOwner = () => { if (!current()) discard(); };
    const unsubscribe = subscribeTranscript(checkOwner);
    const unsubscribeTransition = subscribeSessionTransition(checkOwner);
    const restore = ({ text, attachments }: InitialDraft) => {
      if (!active) return;
      if (!current()) return discard();
      if (!timedOut) {
        stop();
        if (!draftDirtyRef.current) {
          setRecoveredAttachments({ current: attachments });
          draftRef.current = text;
          updateDraftInput(text);
        }
        setDraftReady(true);
        return;
      }
      // Cold starts have no handoff ticket or sessionStorage copy. A late cache hit
      // may still fill an untouched editor, subject to the same live input/IME guard.
      if (!token && (!text || draftDirtyRef.current || draftRef.current)) return stop();
      const saved = attachments?.filter(isValidAttachment) ?? [];
      const apply = (manual: boolean) => {
        if (!current()) return;
        const images = captureRecoveryAttachments();
        const changed = images?.length !== initialImageIds.length
          || images.some((image, index) => image.id !== initialImageIds[index] || !saved.some(item => item.id === image.id));
        if (!images || (!manual && (draftDirtyRef.current || changed))) {
          // A missed or expired ticket only has a regular draft. Do not offer it over a new edit.
          if (!attachments) return discard();
          setPendingRecovery({ restore: () => apply(true), discard });
          return;
        }
        const existing = draftRef.current;
        const next = manual && existing && text && existing !== text ? existing + '\n\n' + text : text || existing;
        if (next !== existing) setDraftInput(next);
        const extra = saved.filter(item => !images.some(image => image.id === item.id));
        stop();
        finishRecovery.current = release;
        setRecoveredAttachments({
          current: [...images, ...extra],
          capturedIds: new Set(images.map(image => image.id)),
          text: next === existing ? undefined : { before: existing, after: next },
        });
        setPendingRecovery(undefined);
      };
      apply(false);
    };
    void readInitialDraft(token, current, () => timedOut).then(restore);
    void pruneDrafts();
    return () => {
      stop();
      release?.();
    };
  }, [setDraftInput]);
  useEffect(() => {
    // Child effects of the same commit, including the Java callbacks, have already run.
    if (draftReady) resolveChatMounted();
  }, [draftReady]);
  useEffect(() => {
    if (!draftReady || !pendingSave.current) return;
    const timer = window.setTimeout(persist, DRAFT_SAVE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [draftInput, draftReady, persist]);
  useEffect(() => {
    if (!draftReady) return;
    window.__ccguiPrepareRecoveryDraft = (token, reload = false) => prepareRecoveryDraft(token, reload, () => {
      // The editor flush updates draftRef immediately, even with animation frames suspended.
      const attachments = captureRecoveryAttachments();
      return attachments ? { text: draftRef.current, attachments } : null;
    });
    const unsubscribe = subscribeSessionTransition(invalidateRecoveryDraft);
    const onVisibility = () => {
      if (document.visibilityState !== 'hidden') return;
      // Timers can stop before either the input or storage debounce has fired.
      captureRecoveryAttachments();
      persist();
    };
    window.addEventListener('pagehide', persist);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      unsubscribe();
      delete window.__ccguiPrepareRecoveryDraft;
      window.removeEventListener('pagehide', persist);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [draftReady, persist]);

  const addToast = useCallback<AddToast>((message, type = 'info', action, gate) => {
    if (message === DEFAULT_STATUS || !message) return;
    const id = `toast-${Date.now()}-${Math.random()}`;
    setToasts((prev) => [...prev, { id, message, type, action, gate }]);
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const clearToasts = useCallback(() => { setToasts([]); }, []);

  const closeChangelogDialog = useCallback(() => {
    setShowChangelogDialog(false);
    // The fixed-position fullscreen overlay can leave ghosting after unmount on macOS JCEF.
    forceWebviewRepaint('changelog-dialog-close');
  }, []);

  const openChangelogDialog = useCallback(() => { setShowChangelogDialog(true); }, []);

  const value = useMemo<UIStateContextValue>(
    () => ({
      currentView, setCurrentView,
      settingsInitialTab, setSettingsInitialTab,
      settingsProviderSubTab, setSettingsProviderSubTab,
      toasts, addToast, dismissToast, clearToasts,
      addModelDialogOpen, setAddModelDialogOpen,
      openChangelogDialog,
      contextInfo, setContextInfo,
      draftInput, setDraftInput, pendingRecovery,
      searchOpen, setSearchOpen,
    }),
    [
      currentView, settingsInitialTab,
      settingsProviderSubTab,
      toasts, addToast, dismissToast, clearToasts,
      addModelDialogOpen,
      openChangelogDialog,
      contextInfo, draftInput, pendingRecovery,
      searchOpen,
    ],
  );

  // Only expose the stable opener. Toggling the overlay must not rerender the chat tree.
  return (
    <UIStateContext.Provider value={value}>
      {draftReady && (
        <RecoveredAttachments.Provider value={recoveredAttachments}>
          {children}
        </RecoveredAttachments.Provider>
      )}
      <ChangelogDialog isOpen={showChangelogDialog} onClose={closeChangelogDialog} />
    </UIStateContext.Provider>
  );
}

export function useUIState(): UIStateContextValue {
  const ctx = useContext(UIStateContext);
  if (ctx === null) {
    throw new Error('useUIState must be used within a UIStateProvider');
  }
  return ctx;
}

export { UIStateContext };
