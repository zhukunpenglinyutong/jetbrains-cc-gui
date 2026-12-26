import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import type { Attachment } from '../types.js';
import { debugLog, debugError } from '../../../utils/debug.js';
import { FLUSH_RECOVERY_DRAFT, invalidateRecoveryDraft } from '../../../contexts/draftStorage';

/** Webview-local key; same-origin chat tabs must never restore each other's images. */
export const ATTACHMENTS_DRAFT_KEY = 'chat-input-attachments-draft';

/** Hand the images to the first mounted editor, including images too large for sessionStorage. */
export const RecoveredAttachments = createContext<RefObject<unknown[] | undefined> | null>(null);

/** Flush pending text and collect live images. A busy editor vetoes replacement with null. */
export function captureRecoveryAttachments(): Attachment[] | null {
  const detail: { attachments?: Attachment[] } = {};
  const flush = new CustomEvent(FLUSH_RECOVERY_DRAFT, { detail, cancelable: true });
  if (!window.dispatchEvent(flush)) return null;
  return detail.attachments ?? loadAttachmentsDraft();
}

/** Never replace the editor with a partial set of attachments. */
export function useRecoveryDraftGuard(isBusy: () => boolean): void {
  useLayoutEffect(() => {
    const guard = (event: Event) => {
      if (isBusy()) event.preventDefault();
    };
    window.addEventListener(FLUSH_RECOVERY_DRAFT, guard);
    return () => window.removeEventListener(FLUSH_RECOVERY_DRAFT, guard);
  }, [isBusy]);
}

/** Maximum size for serialized attachments draft (2MB) */
const MAX_DRAFT_SIZE = 2097152; // 2 * 1024 * 1024

/**
 * Check if error is a quota exceeded error
 */
function isQuotaExceededError(err: unknown): boolean {
  const domError = err as { name?: unknown; code?: unknown } | null;
  const name = typeof domError?.name === 'string' ? domError.name : '';
  const code = typeof domError?.code === 'number' ? domError.code : undefined;

  return (
    name === 'QuotaExceededError' ||
    name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    code === 22 ||
    code === 1014
  );
}

/**
 * Validate if an object is a valid Attachment
 */
export function isValidAttachment(obj: unknown): obj is Attachment {
  if (typeof obj !== 'object' || obj === null) return false;
  const att = obj as Record<string, unknown>;
  return (
    typeof att.id === 'string' &&
    typeof att.fileName === 'string' &&
    typeof att.mediaType === 'string' &&
    typeof att.data === 'string'
  );
}

/**
 * Clear stale data without allowing storage failures to interrupt input or submission.
 */
function discardAttachmentsDraft(): void {
  invalidateRecoveryDraft();
  try {
    window.sessionStorage.removeItem(ATTACHMENTS_DRAFT_KEY);
    debugLog('[AttachmentPersistence] Draft cleared');
  } catch (error) {
    debugError('[AttachmentPersistence] Failed to clear draft:', error);
  }
}

/**
 * Save attachments draft to sessionStorage
 * WARNING: Stores base64-encoded image data which can be large.
 * Drop the previous draft if its replacement cannot be persisted, so removed images stay removed.
 */
function saveAttachmentsDraft(attachments: Attachment[]): void {
  invalidateRecoveryDraft();
  if (attachments.length === 0) {
    discardAttachmentsDraft();
    return;
  }

  try {
    const serialized = JSON.stringify(attachments);

    // Check size before saving to prevent quota errors.
    if (serialized.length > MAX_DRAFT_SIZE) {
      debugError(
        `[AttachmentPersistence] Draft too large (${(serialized.length / 1024).toFixed(1)}KB), ` +
        `max allowed is ${(MAX_DRAFT_SIZE / 1024).toFixed(0)}KB. Skipping save.`
      );
      discardAttachmentsDraft();
      return;
    }

    window.sessionStorage.setItem(ATTACHMENTS_DRAFT_KEY, serialized);
    debugLog(`[AttachmentPersistence] Draft saved, count: ${attachments.length}, size: ${(serialized.length / 1024).toFixed(1)}KB`);
  } catch (error) {
    if (isQuotaExceededError(error)) {
      debugError('[AttachmentPersistence] Storage quota exceeded - cannot save attachments. Try removing some images.');
    } else {
      debugError('[AttachmentPersistence] Failed to save draft:', error);
    }
    discardAttachmentsDraft();
  }
}

/**
 * Load attachments draft from sessionStorage
 * Validates each attachment structure to prevent crashes from corrupted data
 */
function loadAttachmentsDraft(): Attachment[] {
  try {
    const stored = window.sessionStorage.getItem(ATTACHMENTS_DRAFT_KEY);
    if (!stored) {
      return [];
    }

    const parsed = JSON.parse(stored);
    if (!Array.isArray(parsed)) {
      debugError('[AttachmentPersistence] Invalid draft format, expected array');
      window.sessionStorage.removeItem(ATTACHMENTS_DRAFT_KEY);
      return [];
    }

    // Validate each attachment structure
    const validAttachments = parsed.filter((item): item is Attachment => {
      const isValid = isValidAttachment(item);
      if (!isValid) {
        debugError('[AttachmentPersistence] Invalid attachment structure, skipping:', item);
      }
      return isValid;
    });

    if (validAttachments.length < parsed.length) {
      debugError(`[AttachmentPersistence] Skipped ${parsed.length - validAttachments.length} invalid attachments`);
    }

    debugLog('[AttachmentPersistence] Draft loaded, valid count:', validAttachments.length);
    return validAttachments;
  } catch (error) {
    debugError('[AttachmentPersistence] Failed to load draft:', error);
    discardAttachmentsDraft();
    return [];
  }
}

export interface UseAttachmentPersistenceOptions {
  /**
   * Current attachments state
   */
  attachments: Attachment[];
  /**
   * Whether the component is in controlled mode (external attachments)
   * If true, persistence is disabled (parent manages state)
   */
  isControlled: boolean;
  /**
   * Callback to restore attachments from sessionStorage on mount. It must adopt the
   * given array as-is, so the follow-up save can recognize the restored state.
   */
  onRestore: (attachments: Attachment[]) => void;
}

export interface UseAttachmentPersistenceReturn {
  /**
   * Save current attachments to sessionStorage
   */
  saveDraft: () => void;
  /**
   * Clear attachments draft from sessionStorage
   */
  clearDraft: () => void;
}

/**
 * useAttachmentPersistence - Persist input box attachments to sessionStorage
 *
 * IMPORTANT: This hook stores attachment metadata AND base64-encoded image data
 * in sessionStorage, which has limited quota (typically 5-10MB per domain).
 * Large images or multiple attachments may exceed the 2MB limit and fail to persist.
 *
 * Current Limitations:
 * - Max draft size: 2MB (base64 images can be 1-5MB each)
 * - If size exceeds limit or saving fails, the previous draft is discarded
 * - Consider IndexedDB for larger attachments in future
 *
 * Features:
 * - Auto-restore attachments on mount (uncontrolled mode only)
 * - Auto-save on attachments change (via useEffect)
 * - Clear draft when attachments are submitted
 * - Validates attachment structure on load to prevent crashes
 * - Handles sessionStorage quota errors gracefully
 *
 * sessionStorage belongs to one top-level webview, so drafts survive input remounts
 * and page reloads without leaking into another tab. Never migrate the old
 * localStorage draft: it has no owner and may belong to a different conversation.
 *
 * @param options.attachments - Current attachments state
 * @param options.isControlled - Whether parent manages attachments (if true, persistence disabled)
 * @param options.onRestore - Callback to restore attachments from sessionStorage on mount;
 *   it must adopt the given array as-is so the follow-up save can recognize the restore.
 * @returns Methods to manually save or clear draft (auto-save is default)
 */
export function useAttachmentPersistence({
  attachments,
  isControlled,
  onRestore,
}: UseAttachmentPersistenceOptions): UseAttachmentPersistenceReturn {
  const isFirstMountRef = useRef(true);
  const prevAttachmentsRef = useRef<Attachment[]>([]);
  const restoredDraftRef = useRef<Attachment[] | null>(null);
  const recovered = useContext(RecoveredAttachments);

  useLayoutEffect(() => {
    if (isControlled) return;
    const capture = (event: Event) => {
      (event as CustomEvent).detail.attachments = attachments;
    };
    window.addEventListener(FLUSH_RECOVERY_DRAFT, capture);
    return () => window.removeEventListener(FLUSH_RECOVERY_DRAFT, capture);
  }, [attachments, isControlled]);

  // Restore draft on mount (uncontrolled mode only)
  useEffect(() => {
    if (isControlled || (!isFirstMountRef.current && !recovered?.current)) return;

    isFirstMountRef.current = false;

    const handoff = recovered?.current;
    if (recovered) recovered.current = undefined;
    const draft = handoff ? handoff.filter(isValidAttachment) : loadAttachmentsDraft();
    if (handoff) saveAttachmentsDraft(draft);
    if (draft.length > 0) {
      restoredDraftRef.current = draft;
      onRestore(draft);
    }
  }, [isControlled, onRestore, recovered]);

  // Auto-save on attachments change (uncontrolled mode only)
  useEffect(() => {
    if (isControlled) return;

    // Skip saving if attachments haven't actually changed (avoid infinite loops)
    const prevAttachments = prevAttachmentsRef.current;
    const hasChanged =
      attachments.length !== prevAttachments.length ||
      attachments.some((att, i) => att.id !== prevAttachments[i]?.id);

    if (!hasChanged) return;

    prevAttachmentsRef.current = attachments;
    // Restoring already-persisted data must not rewrite it, especially when storage is full.
    const restoredDraft = restoredDraftRef.current;
    restoredDraftRef.current = null;
    if (attachments === restoredDraft) return;

    saveAttachmentsDraft(attachments);
  }, [attachments, isControlled]);

  // Manual save (for controlled mode or explicit saves)
  const saveDraft = useCallback(() => {
    saveAttachmentsDraft(attachments);
  }, [attachments]);

  return { saveDraft, clearDraft: discardAttachmentsDraft };
}
