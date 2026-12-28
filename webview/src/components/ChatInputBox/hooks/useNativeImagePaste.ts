import { useCallback, useEffect, useRef } from 'react';
import { sendBridgeEvent } from '../../../utils/bridge.js';
import type { Attachment } from '../types.js';
import { generateId } from '../utils/generateId.js';
import type { QueuePastedImage } from './pasteAndDropImages.js';

const NATIVE_IMAGE_TIMEOUT_MS = 30000;
const IMAGE_SCOPE_RETRY_MS = 1000;
/** Bounded polling: afterwards the bridge-ready event (or the next draft) re-arms. */
const IMAGE_SCOPE_RETRY_LIMIT = 30;

/** Announce the current draft to Java, including an empty id when the editor retires. */
function useNativeImageScope(mountedRef: React.RefObject<boolean>) {
  const draftScopeIdRef = useRef<string | null>(null);
  const scopeRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scopeRetryAttemptsRef = useRef(0);

  const publishImageScope = useCallback(function publishImageScope() {
    if (scopeRetryTimerRef.current !== null) {
      clearTimeout(scopeRetryTimerRef.current);
      scopeRetryTimerRef.current = null;
    }
    const sent = sendBridgeEvent('paste_image_scope', draftScopeIdRef.current ?? '');
    if (sent) {
      scopeRetryAttemptsRef.current = 0;
      return;
    }
    // Native offers need this handshake; a refused send cannot disable pastes
    // for the rest of the draft. Retry the current id, never a retired one —
    // but stop short of an endless 1s poll when no bridge ever attaches: the
    // BRIDGE_READY_EVENT listener and the next draft re-arm publication.
    if (mountedRef.current && scopeRetryAttemptsRef.current < IMAGE_SCOPE_RETRY_LIMIT) {
      scopeRetryAttemptsRef.current += 1;
      scopeRetryTimerRef.current = setTimeout(publishImageScope, IMAGE_SCOPE_RETRY_MS);
    }
  }, [mountedRef]);

  const republishImageScope = useCallback(() => {
    scopeRetryAttemptsRef.current = 0;
    publishImageScope();
  }, [publishImageScope]);

  return { draftScopeIdRef, republishImageScope };
}

/** Tie each native request, its reply and its timeout to one draft. */
export function useNativeImagePaste(mountedRef: React.RefObject<boolean>, queuePastedImage: QueuePastedImage) {
  const nativeRequestsRef = useRef(new Map<string, (attachment: Attachment | null) => void>());
  const { draftScopeIdRef, republishImageScope } = useNativeImageScope(mountedRef);

  const resetNativeImages = useCallback(() => {
    for (const finish of nativeRequestsRef.current.values()) finish(null);
    nativeRequestsRef.current.clear();
    // Native gestures bind to this id before their queued offer can reach a replacement draft.
    draftScopeIdRef.current = mountedRef.current ? generateId() : null;
    republishImageScope();
  }, [draftScopeIdRef, mountedRef, republishImageScope]);

  const requestNativeImage = useCallback((snapshotId?: string) => {
    queuePastedImage(() => new Promise<Attachment | null>((resolve) => {
      const requestId = generateId();
      const finish = (attachment: Attachment | null) => {
        clearTimeout(timeout);
        nativeRequestsRef.current.delete(requestId);
        resolve(attachment);
      };
      // Lost bridge replies must release the draft without accepting a later, obsolete image.
      const timeout = setTimeout(() => finish(null), NATIVE_IMAGE_TIMEOUT_MS);
      nativeRequestsRef.current.set(requestId, finish);
      // Native actions already captured the clipboard; claiming that snapshot must not reread newer contents.
      const request = snapshotId
        ? JSON.stringify({ requestId, snapshotId, scopeId: draftScopeIdRef.current })
        : requestId;
      if (!sendBridgeEvent('paste_image', request)) finish(null);
    }), 'java-bridge', snapshotId);
  }, [queuePastedImage, draftScopeIdRef]);

  // Listen for image paste events dispatched from Java side (when clipboard has image but no text)
  useEffect(() => {
    const onJavaPasteImage = (e: Event) => {
      const { base64, mediaType, requestId } = (e as CustomEvent).detail ?? {};
      // A request can outlive its session or draft; only its original pending owner may consume it.
      const finish = requestId ? nativeRequestsRef.current.get(requestId) : undefined;
      if (requestId && !finish) return;
      if (!base64) {
        finish?.(null);
        return;
      }
      const ext = mediaType?.split('/')[1] || 'png';
      const attachment: Attachment = {
        id: generateId(),
        fileName: `pasted-image-${Date.now()}.${ext}`,
        mediaType: mediaType || 'image/png',
        data: base64,
      };

      if (finish) finish(attachment);
      else queuePastedImage(() => Promise.resolve(attachment), 'java-bridge');
    };
    const onNativePasteRequest = (event: Event) => {
      const { snapshotId, scopeId } = (event as CustomEvent<{ snapshotId?: string; scopeId?: string }>).detail ?? {};
      if (snapshotId && (!scopeId || scopeId !== draftScopeIdRef.current)) return;
      requestNativeImage(snapshotId);
    };
    window.addEventListener('java-request-paste-image', onNativePasteRequest);
    window.addEventListener('java-paste-image', onJavaPasteImage);
    return () => {
      window.removeEventListener('java-paste-image', onJavaPasteImage);
      window.removeEventListener('java-request-paste-image', onNativePasteRequest);
    };
  }, [draftScopeIdRef, queuePastedImage, requestNativeImage]);

  return { requestNativeImage, resetNativeImages, republishImageScope };
}
