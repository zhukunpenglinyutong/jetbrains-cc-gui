import { useCallback, useRef, useState } from 'react';
import type { Attachment } from '../types.js';
import { generateId } from '../utils/generateId.js';
import { debugError } from '../../../utils/debug.js';
import { invalidateRecoveryDraft } from '../../../contexts/draftStorage.js';
import { useRecoveryDraftGuard } from './useAttachmentPersistence.js';

export interface UseAttachmentHandlersOptions {
  externalAttachments: Attachment[] | undefined;
  onAddAttachment?: (files: FileList) => void;
  onRemoveAttachment?: (id: string) => void;
  setInternalAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>;
}

/**
 * useAttachmentHandlers - Handle attachment add/remove
 *
 * Supports both controlled (external) and uncontrolled (internal) attachment modes.
 */
export function useAttachmentHandlers({
  externalAttachments,
  onAddAttachment,
  onRemoveAttachment,
  setInternalAttachments,
}: UseAttachmentHandlersOptions) {
  // Count starts immediately, but release each read only after React commits its result.
  const startedReads = useRef(0);
  const [committedReads, setCommittedReads] = useState(0);
  const hasPendingReads = useCallback(() => startedReads.current > committedReads, [committedReads]);
  useRecoveryDraftGuard(hasPendingReads);

  const handleAddAttachment = useCallback(
    (files: FileList) => {
      if (externalAttachments !== undefined) {
        onAddAttachment?.(files);
        return;
      }

      Array.from(files).forEach((file) => {
        const reader = new FileReader();
        reader.onload = () => {
          const result = reader.result;
          if (typeof result !== 'string') return;
          const commaIndex = result.indexOf(',');
          if (commaIndex === -1) return;
          const base64 = result.substring(commaIndex + 1);
          const attachment: Attachment = {
            id: generateId(),
            fileName: file.name,
            mediaType: file.type || 'application/octet-stream',
            data: base64,
          };
          setInternalAttachments((prev) => [...prev, attachment]);
        };
        reader.onerror = () => {
          debugError('[useAttachmentHandlers] Failed to read file:', file.name);
        };
        reader.onabort = () => {
          debugError('[useAttachmentHandlers] File read aborted:', file.name);
        };
        reader.onloadend = () => setCommittedReads(count => count + 1);
        reader.readAsDataURL(file);
        startedReads.current++;
        invalidateRecoveryDraft();
      });
    },
    [externalAttachments, onAddAttachment, setInternalAttachments]
  );

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      if (externalAttachments !== undefined) {
        onRemoveAttachment?.(id);
        return;
      }
      setInternalAttachments((prev) => prev.filter((a) => a.id !== id));
    },
    [externalAttachments, onRemoveAttachment, setInternalAttachments]
  );

  return { handleAddAttachment, handleRemoveAttachment };
}

