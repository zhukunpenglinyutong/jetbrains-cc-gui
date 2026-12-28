import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { invalidateRecoveryDraft } from '../../../contexts/draftStorage.js';
import { BRIDGE_READY_EVENT } from '../../../utils/bridgeStartup.js';
import type { Attachment } from '../types.js';
import { createImagePasteDedupe } from '../utils/imagePasteDedupe.js';
import type { QueuePastedImage } from './pasteAndDropImages.js';
import { useRecoveryDraftGuard } from './useAttachmentPersistence.js';
import { useNativeImagePaste } from './useNativeImagePaste.js';

interface ImagePasteScope {
  dedupe: ReturnType<typeof createImagePasteDedupe>;
  pending: number;
  publication: number;
  processing: Promise<void>;
}

// Attach the rejection handler now so a later read cannot reject unobserved while waiting its turn.
function startImageRead(prepare: () => Promise<Attachment | null>) {
  try {
    return prepare().catch((error) => {
      console.warn('Failed to prepare clipboard image', error);
      return null;
    });
  } catch (error) {
    console.warn('Failed to prepare clipboard image', error);
    return Promise.resolve(null);
  }
}

/**
 * One keystroke can deliver the same clipboard image twice (webview paste
 * event and a Java producer); only the first delivery becomes an attachment.
 */
export function useDraftImageQueue(
  currentSessionId: string | null,
  setInternalAttachments: React.Dispatch<React.SetStateAction<Attachment[]>>,
) {
  // Lazy per-draft state avoids rebuilding the dedupe cache on every input render.
  const pasteScopeRef = useRef<ImagePasteScope | null>(null);
  const mountedRef = useRef(false);
  const publicationSequenceRef = useRef(0);
  const committedPublicationRef = useRef(0);
  const [publication, setPublication] = useState(0);
  const [isPreparingImages, setIsPreparingImages] = useState(false);

  const hasPendingImagePastes = useCallback(() => {
    const scope = pasteScopeRef.current;
    return !!scope && (scope.pending > 0 || scope.publication > committedPublicationRef.current);
  }, []);

  const queuePastedImage = useCallback<QueuePastedImage>((prepare, source, gestureId) => {
    if (!mountedRef.current) return;
    const scope = pasteScopeRef.current ??= {
      dedupe: createImagePasteDedupe(),
      pending: 0,
      publication: 0,
      processing: Promise.resolve(),
    };
    const arrivedAt = Date.now();
    // Capture ownership before FileReader starts, not after its callback or pixel decoding finishes.
    scope.pending++;
    invalidateRecoveryDraft();
    setIsPreparingImages(true);
    // Start independent reads immediately, but commit their decisions in gesture order.
    const prepared = startImageRead(prepare);
    scope.processing = scope.processing.then(async () => {
      try {
        const attachment = await prepared;
        if (!attachment || !mountedRef.current || pasteScopeRef.current !== scope) return;
        const accepted = source === null || await scope.dedupe.isNewPaste(attachment, source, arrivedAt, gestureId);
        if (accepted && mountedRef.current && pasteScopeRef.current === scope) {
          scope.publication = ++publicationSequenceRef.current;
          setInternalAttachments((prev) => pasteScopeRef.current === scope ? [...prev, attachment] : prev);
          setPublication(scope.publication);
        }
      } catch (error) {
        console.warn('Failed to prepare clipboard image', error);
      } finally {
        scope.pending--;
        if (mountedRef.current && pasteScopeRef.current === scope) {
          setIsPreparingImages(hasPendingImagePastes());
        }
      }
    });
  }, [setInternalAttachments, hasPendingImagePastes]);

  const { requestNativeImage, resetNativeImages, republishImageScope } = useNativeImagePaste(
    mountedRef,
    queuePastedImage,
  );

  const invalidateImagePastes = useCallback(() => {
    pasteScopeRef.current = null;
    resetNativeImages();
    if (mountedRef.current) {
      setIsPreparingImages(false);
    }
  }, [resetNativeImages]);

  useLayoutEffect(() => {
    mountedRef.current = true;
    window.addEventListener(BRIDGE_READY_EVENT, republishImageScope);
    invalidateImagePastes();
    return () => {
      mountedRef.current = false;
      window.removeEventListener(BRIDGE_READY_EVENT, republishImageScope);
      invalidateImagePastes();
    };
  }, [currentSessionId, invalidateImagePastes, republishImageScope]);

  useRecoveryDraftGuard(hasPendingImagePastes);

  useLayoutEffect(() => {
    // This state update shares the attachment update's batch; a native submit cannot observe readiness first.
    committedPublicationRef.current = publication;
    if (mountedRef.current) setIsPreparingImages(hasPendingImagePastes());
  }, [publication, hasPendingImagePastes]);

  return {
    queuePastedImage,
    requestNativeImage,
    isPreparingImages,
    hasPendingImagePastes,
    invalidateImagePastes,
  };
}
